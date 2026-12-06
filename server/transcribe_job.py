# -*- coding: utf-8 -*-
"""Фоновая расшифровка файлов: ffmpeg → диаризация (sherpa-onnx) → ASR по сегментам.

Задача выполняется в ОТДЕЛЬНОМ ПРОЦЕССЕ: распознавание занимает CPU на минуты и
в потоке душило бы event loop сервиса (HTTP перестаёт отвечать). Прогресс и
результат приходят через multiprocessing.Queue.
"""
import multiprocessing
from collections import OrderedDict
import os
import queue
import shutil
import subprocess
import tempfile
import threading
import time
import uuid
import wave

import numpy as np

from media_fetch import download as download_link

SAMPLE_RATE = 16000
CHUNK = int(SAMPLE_RATE * 0.32)
MAX_JOBS = 20
DOWNLOAD_TIMEOUT = 900      # 15 минут на скачивание
INACTIVITY_SECONDS = 1800   # 30 минут без единого события — считаем зависанием


def read_wav_mono(path):
    with wave.open(path, "rb") as fd:
        if fd.getnchannels() != 1 or fd.getsampwidth() != 2:
            raise ValueError("ожидался WAV 16-бит моно")
        rate = fd.getframerate()
        frames = fd.readframes(fd.getnframes())
    if rate != SAMPLE_RATE:
        raise ValueError("ожидался WAV 16 кГц, получен %d" % rate)
    return np.frombuffer(frames, dtype="<i2")


# --------------------------------------------------------------------------
#  работа в дочернем процессе
# --------------------------------------------------------------------------
def download_with_heartbeat(config, link, workdir, send):
    """Скачивание в отдельном потоке: раз в 10 секунд шлём признак жизни."""
    box = {}

    def run():
        try:
            box["ok"] = download_link(
                link.get("url"), link.get("start"), link.get("end"),
                ffmpeg=config.get("ffmpeg"), workdir=workdir,
                progress=lambda text: box.__setitem__("stage", text))
        except Exception as exc:               # noqa: BLE001 — ошибку вернём наверх
            box["error"] = exc

    thread = threading.Thread(target=run, daemon=True)
    thread.start()
    started = time.time()
    while thread.is_alive():
        thread.join(timeout=10)
        elapsed = int(time.time() - started)
        if elapsed > DOWNLOAD_TIMEOUT:
            raise RuntimeError("скачивание не завершилось за %d минут" % (DOWNLOAD_TIMEOUT // 60))
        if thread.is_alive():
            send(stage=box.get("stage") or "загрузка", progress=3)
    if "error" in box:
        raise box["error"]
    return box["ok"]


def worker_entry(config, path, speakers, names, events, remove_after, original_name="", link=None):
    """Точка входа дочернего процесса. Общается только через events (Queue)."""
    workdir = tempfile.mkdtemp(prefix="tb_tr_")
    try:
        def send(**payload):
            events.put(payload)

        media_path = None
        if link:
            send(stage="загрузка видео", progress=2)
            media_root = config.get("media_dir")
            media_dir = None
            if media_root:
                os.makedirs(media_root, exist_ok=True)
                media_dir = tempfile.mkdtemp(prefix="media_", dir=media_root)
            path, link_title = download_with_heartbeat(
                config, link, media_dir or workdir, send)
            media_path = path
            if media_path and not os.path.exists(media_path):
                folder = os.path.dirname(media_path)
                try:
                    for entry in os.listdir(folder):
                        candidate = os.path.join(folder, entry)
                        if os.path.isfile(candidate) and entry != "ready":
                            media_path = candidate
                            break
                except OSError:
                    media_path = None
            original_name = original_name or link_title or "video"
            remove_after = False   # скачанное хранит уборщик (5 минут после готовности)
        send(stage="подготовка аудио", progress=6)
        wav_path = os.path.join(workdir, "audio.wav")
        convert(config, path, wav_path)
        samples = read_wav_mono(wav_path)
        duration = len(samples) / float(SAMPLE_RATE)

        solo = int(speakers) == 0
        warning = None
        t_asr = time.time()
        if solo:
            send(stage="распознавание", progress=10, duration=round(duration, 1))
            plain, timed_rows = transcribe_solo(config, samples, send)
            rows = [{"start": row["start"], "end": row["end"], "speaker": 0, "text": row["text"]}
                    for row in timed_rows]
            text = plain
            payload = {"segments": rows, "text": text, "duration": round(duration, 1),
                       "diarization": False, "solo": True,
                       "timings": {"asr": round(time.time() - t_asr, 1)},
                       "coverage_before": 100,
                       "recovered_seconds": 0.0, "recovered_count": 0,
                       "timed": "\n".join("[%s] %s" % (format_time(row["start"]), row["text"])
                                           for row in rows)}
        else:
            send(stage="диаризация", progress=10, duration=round(duration, 1))
            t_diar = time.time()
            try:
                segments = diarize(config, samples, speakers)
            except Exception as exc:
                warning = "диаризация недоступна: %s" % exc
                segments = [{"start": 0.0, "end": duration, "speaker": 0}]

            send(stage="распознавание", progress=15,
                 speakers=len({seg["speaker"] for seg in segments}),
                 segments_total=len(segments), warning=warning)

            diarize_s = round(time.time() - t_diar, 1)
            t_asr = time.time()
            rows = transcribe(config, samples, segments, send)
            asr_s = round(time.time() - t_asr, 1)
            coverage_before = round(100.0 * covered_seconds(rows) / max(1.0, duration))
            t_rec = time.time()
            rows, recovered_seconds, recovered_count = recovery_pass(
                config, samples, rows, duration, send, names)
            recovery_s = round(time.time() - t_rec, 1)
            text = format_rows(rows, names)
            payload = {"segments": rows, "text": text, "duration": round(duration, 1),
                       "diarization": warning is None, "solo": False,
                       "timed": text,
                       "coverage_before": coverage_before,
                       "recovered_seconds": recovered_seconds,
                       "recovered_count": recovered_count,
                       "timings": {"diarize": diarize_s, "asr": asr_s, "recovery": recovery_s}}
        rows = payload.get("segments") or []
        payload["labels"] = len({row.get("speaker") for row in rows})
        payload["speech"] = round(covered_seconds(rows), 1)
        payload["gaps"] = find_gaps(rows, duration)
        payload["input_name"] = original_name or os.path.basename(path)
        # Куда и под каким именем агент сохранит документ: имя из поля
        # «Название файла .txt после транскрибации», папка — Рабочий стол.
        desktop = os.path.join(os.path.expanduser("~"), "Desktop")
        if not os.path.isdir(desktop):
            desktop = os.path.expanduser("~")
        payload["desktop"] = desktop
        payload["doc_name"] = safe_name(original_name) + ".docx"

        saved = save_result(config, original_name or os.path.basename(path), payload)
        if saved:
            payload["saved"] = saved
            payload["saved_json"] = os.path.splitext(saved)[0] + ".json"
            if payload.get("timed"):
                payload["saved_timed"] = os.path.splitext(saved)[0] + " (тайм-коды).txt"
        for key, config_key in (("rules", "rules_path"), ("asr_rules", "asr_rules_path"),
                                ("instructions", "agent_path")):
            value = config.get(config_key)
            if value and os.path.exists(value):
                payload[key] = os.path.abspath(value)
        if media_path:
            payload["media"] = os.path.abspath(media_path)
            payload["media_name"] = safe_name(original_name or "видео") + os.path.splitext(media_path)[1]
            payload["media_ttl_min"] = int(config.get("media_ttl_min", 5))
            try:
                with open(os.path.join(os.path.dirname(media_path), "ready"), "w", encoding="utf-8") as marker:
                    marker.write(str(time.time()))
            except OSError:
                pass
        send(result=payload, stage="готово", progress=100)
    except Exception as exc:
        events.put({"error": str(exc)[:400]})
    finally:
        shutil.rmtree(workdir, ignore_errors=True)
        if remove_after:
            try:
                os.remove(path)
            except OSError:
                pass
        events.put({"finished": True})


def safe_name(text, fallback="audio"):
    """Имя файла без запрещённых символов и лишних пробелов."""
    base = os.path.splitext(os.path.basename(str(text or "")))[0]
    cleaned = "".join(ch for ch in base if ch not in '<>:"/\\|?*' and ord(ch) >= 32)
    cleaned = " ".join(cleaned.split())[:80].strip(" .")
    return cleaned or fallback


def save_result(config, original_name, result):
    """Пишет .txt и .json рядом, в папку расшифровок. Возвращает путь к txt."""
    folder = config.get("output_dir")
    if not folder:
        return None
    try:
        os.makedirs(folder, exist_ok=True)
        safe = safe_name(original_name)
        stamp = time.strftime("%Y%m%d-%H%M%S")
        txt_path = os.path.join(folder, "%s %s.txt" % (safe, stamp))
        with open(txt_path, "w", encoding="utf-8", newline="\n") as fd:
            fd.write(result["text"])
        if result.get("timed"):
            timed_path = os.path.splitext(txt_path)[0] + " (тайм-коды).txt"
            with open(timed_path, "w", encoding="utf-8", newline="\n") as fd:
                fd.write(result["timed"])
        json_path = os.path.splitext(txt_path)[0] + ".json"
        import json as _json
        with open(json_path, "w", encoding="utf-8", newline="\n") as fd:
            _json.dump(result, fd, ensure_ascii=False, indent=2)
        return os.path.abspath(txt_path)
    except Exception:
        return None


def speaker_name(speaker, names):
    if names and 0 <= speaker < len(names) and str(names[speaker]).strip():
        return str(names[speaker]).strip()
    return "Спикер %d" % (speaker + 1)


def convert(config, source, target):
    ffmpeg = config.get("ffmpeg")
    if not ffmpeg or not os.path.exists(ffmpeg):
        raise RuntimeError("не найден ffmpeg")
    subprocess.run([ffmpeg, "-y", "-hide_banner", "-loglevel", "error",
                    "-i", source, "-ac", "1", "-ar", str(SAMPLE_RATE),
                    "-sample_fmt", "s16", target], check=True, timeout=1800)


def diarize(config, samples, speakers):
    import sherpa_onnx

    seg_model = config.get("seg_model")
    emb_model = config.get("emb_model")
    if not seg_model or not os.path.exists(seg_model):
        raise RuntimeError("нет модели сегментации")
    if not emb_model or not os.path.exists(emb_model):
        raise RuntimeError("нет модели отпечатков")

    threads = int(config.get("threads", 2))
    diarization = sherpa_onnx.OfflineSpeakerDiarizationConfig(
        segmentation=sherpa_onnx.OfflineSpeakerSegmentationModelConfig(
            pyannote=sherpa_onnx.OfflineSpeakerSegmentationPyannoteModelConfig(model=seg_model),
            num_threads=threads),
        embedding=sherpa_onnx.SpeakerEmbeddingExtractorConfig(model=emb_model, num_threads=threads),
        clustering=sherpa_onnx.FastClusteringConfig(
            num_clusters=int(speakers) if int(speakers) > 0 else -1, threshold=0.5),
        min_duration_on=0.3,
        min_duration_off=0.5,
    )
    diarizer = sherpa_onnx.OfflineSpeakerDiarization(diarization)
    audio = samples.astype(np.float32) / 32768.0
    result = diarizer.process(audio)
    segments = [{"start": float(seg.start), "end": float(seg.end), "speaker": int(seg.speaker)}
                for seg in result.sort_by_start_time()]

    # Наша модель отпечатков: границы сегментов остаются от pyannote,
    # пересчитываются только номера спикеров.
    engine = str(config.get("diar_engine") or "titanet")
    model = config.get("ecapa_model")
    if engine == "ecapa" and model and os.path.exists(model):
        from ecapa_diar import rediarize
        segments = rediarize(model, samples, segments, int(speakers),
                             float(config.get("diar_threshold", 0.44)),
                             threads=threads)
    return segments


BLOCK_SECONDS = 15


def format_time(seconds):
    return "%d:%02d" % (int(seconds) // 60, int(seconds) % 60)


RECOVERY_MIN_GAP = 4.0      # короче — не трогаем, там обычно пауза или шум
RECOVERY_MAX_SECONDS = 3600  # предохранитель: не довычитывать больше часа за проход


def spread_block_times(timed, block_seconds=BLOCK_SECONDS):
    """Делит время 15-секундного блока между предложениями пропорционально длине.

    transcribe_solo ставит всем предложениям одного блока время его начала —
    для тайм-кодов в оглавлении это слишком грубо.
    """
    groups = OrderedDict()
    for item in timed:
        key = round(float(item["start"]), 1)
        groups.setdefault(key, []).append(item)
    for block_start, items in groups.items():
        block_end = block_start + block_seconds
        weights = [max(1, len(str(item.get("text") or ""))) for item in items]
        total = float(sum(weights))
        cursor = block_start
        for item, weight in zip(items, weights):
            share = (block_end - block_start) * weight / total
            yield item, cursor, min(block_end, cursor + share)
            cursor += share


def covered_seconds(rows):
    """Длина записи, покрытая репликами, без двойного счёта перекрытий.

    В восстановленных участках несколько предложений делят один 15-секундный блок,
    поэтому простая сумма длительностей завышает покрытие.
    """
    spans = sorted((float(row.get("start") or 0), float(row.get("end") or 0)) for row in rows)
    total = 0.0
    start = end = None
    for left, right in spans:
        if end is None:
            start, end = left, right
        elif left <= end:
            end = max(end, right)
        else:
            total += end - start
            start, end = left, right
    if end is not None:
        total += end - start
    return total


def nearest_speaker(rows, moment):
    """Спикер для восстановленного участка: ближайшая реплика до него, иначе первая."""
    best = None
    for row in rows:
        end = float(row.get("end") or 0)
        if end <= moment and (best is None or end >= float(best.get("end") or 0)):
            best = row
    if best is None and rows:
        best = min(rows, key=lambda row: float(row.get("start") or 0))
    return int(best["speaker"]) if best else 0


def recovery_pass(config, samples, rows, duration, send, names=None):
    """Второй проход по участкам, которые диаризация не увидела.

    Модель сегментации иногда «слепнет» и выбрасывает куски речи целиком. Здесь
    такие участки распознаются тем же движком без диаризации, по предложениям.
    Спикер наследуется от ближайшей реплики и помечается флагом recovered.
    """
    gaps = find_gaps(rows, duration, min_len=RECOVERY_MIN_GAP)
    if not gaps:
        return rows, 0.0, 0
    total = sum(float(gap["end"]) - float(gap["start"]) for gap in gaps)
    if total > RECOVERY_MAX_SECONDS:
        send(stage="довычитка", warning="пропусков больше часа — довычитка пропущена")
        return rows, 0.0, 0

    recovered, covered = [], 0.0
    for index, gap in enumerate(gaps):
        start, end = float(gap["start"]), float(gap["end"])
        piece = samples[int(start * SAMPLE_RATE):int(end * SAMPLE_RATE)]
        if piece.size < int(SAMPLE_RATE * RECOVERY_MIN_GAP):
            continue
        send(stage="довычитка %d из %d" % (index + 1, len(gaps)),
             progress=88 + int(10 * (index + 1) / max(1, len(gaps))))
        try:
            _plain, timed = transcribe_solo(config, piece, lambda **kwargs: None)
        except Exception:
            continue
        speaker = nearest_speaker(rows, start)
        for item, item_start, item_end in spread_block_times(timed):
            body = str(item.get("text") or "").strip()
            if len(body) < 3:
                continue
            recovered.append({
                "start": round(min(duration, start + item_start), 1),
                "end": round(min(duration, start + item_end), 1),
                "speaker": speaker,
                "text": body,
                "recovered": True,
            })
        covered += end - start
    if not recovered:
        return rows, 0.0, 0
    merged = sorted(list(rows) + recovered, key=lambda row: float(row.get("start") or 0))
    return merged, round(covered, 1), len(recovered)


def format_rows(rows, names=None):
    """Текст расшифровки. Восстановленные вторым проходом реплики помечены «(восст.)»."""
    lines = []
    for row in rows:
        label = speaker_name(row.get("speaker", 0), names or [])
        if row.get("recovered"):
            label += " (восст.)"
        lines.append("[%d:%02d] %s: %s" % (int(row["start"]) // 60, int(row["start"]) % 60,
                                           label, row["text"]))
    return "\n".join(lines)


def find_gaps(rows, duration, min_len=15.0):
    """Участки записи, куда не попала ни одна реплика: движок теряет речь на стыках."""
    gaps = []
    cursor = 0.0
    for row in sorted(rows, key=lambda item: float(item.get("start") or 0)):
        start = float(row.get("start") or 0)
        end = float(row.get("end") or start)
        if start - cursor >= min_len:
            gaps.append({"start": round(cursor, 1), "end": round(start, 1),
                         "seconds": round(start - cursor, 1),
                         "span": "%s–%s" % (format_time(cursor), format_time(start))})
        cursor = max(cursor, end)
    if duration - cursor >= min_len:
        gaps.append({"start": round(cursor, 1), "end": round(duration, 1),
                     "seconds": round(duration - cursor, 1),
                     "span": "%s–%s" % (format_time(cursor), format_time(duration))})
    return gaps


def transcribe_solo(config, samples, send):
    """Один голос: текст подряд + тайм-коды по предложениям."""
    import re
    import sys
    sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
    from g4_onnx_engine import GigaAMv4Onnx

    engine = GigaAMv4Onnx(config["model_dir"], 320, int(config.get("threads", 4)))
    engine.reset()
    block = int(SAMPLE_RATE * BLOCK_SECONDS)
    total = max(1, len(samples))

    cumulative = ""
    marks = []          # (длина текста на конец блока, время начала блока)
    for start in range(0, len(samples), block):
        piece = samples[start:start + block]
        for inner in range(0, piece.size, CHUNK):
            cumulative += engine.feed(piece[inner:inner + CHUNK])
        marks.append((len(cumulative), start / SAMPLE_RATE))
        send(progress=10 + int(85 * min(1.0, (start + piece.size) / total)))
    cumulative += engine.flush()

    plain = " ".join(cumulative.split())
    sentence = re.compile(r"[^.!?…]+[.!?…]+[»\")]*")
    rows = []
    position = 0
    while position < len(plain):
        match = sentence.match(plain, position)
        if match is None:
            break
        piece_text = match.group(0).strip()
        piece_end = match.end()
        position = match.end()
        if not piece_text:
            continue
        moment = None
        for length, start_time in marks:
            if length >= piece_end:
                moment = start_time
                break
        if moment is None:
            moment = marks[-1][1] if marks else 0.0
        rows.append({"start": round(moment, 1),
                     "end": round(min(len(samples) / SAMPLE_RATE, moment + BLOCK_SECONDS), 1),
                     "text": piece_text})
    if not rows and plain:
        rows.append({"start": 0.0, "end": round(len(samples) / SAMPLE_RATE, 1), "text": plain})
    return plain, rows


def transcribe(config, samples, segments, send):
    import sys
    sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
    from g4_onnx_engine import GigaAMv4Onnx

    engine = GigaAMv4Onnx(config["model_dir"], 320, int(config.get("threads", 4)))
    rows = []
    total = max(1, len(segments))
    for index, segment in enumerate(segments):
        start = max(0, int(segment["start"] * SAMPLE_RATE))
        end = int(segment["end"] * SAMPLE_RATE)
        piece = samples[start:end]
        if piece.size >= 4000:
            engine.reset()
            text = ""
            for offset in range(0, piece.size, CHUNK):
                text += engine.feed(piece[offset:offset + CHUNK])
            text += engine.flush()
            text = text.strip()
            if text:
                rows.append({"start": round(segment["start"], 1),
                             "end": round(segment["end"], 1),
                             "speaker": segment["speaker"],
                             "text": text})
        send(progress=15 + int(85 * (index + 1) / total))
    return rows


# --------------------------------------------------------------------------
#  менеджер задач в сервисе
# --------------------------------------------------------------------------
class JobManager:
    def __init__(self, config):
        self.config = config
        self.jobs = {}
        self.lock = threading.Lock()

    def submit(self, path=None, original_name="", speakers=-1, names=None, remove_after=False, link=None):
        job_id = uuid.uuid4().hex[:12]
        events = multiprocessing.Queue()
        process = multiprocessing.Process(
            target=worker_entry,
            args=(self.config, path, speakers, names or [], events, remove_after,
                  original_name or (os.path.basename(path) if path else ""), link),
            daemon=True)
        job = {
            "id": job_id,
            "state": "queued",
            "stage": "в очереди",
            "progress": 0,
            "file": original_name or (os.path.basename(path) if path else "ссылка"),
            "created": time.time(),
            "result": None,
            "error": None,
            "_events": events,
            "_process": process,
        }
        with self.lock:
            self.jobs[job_id] = job
            self._trim()
        process.start()
        threading.Thread(target=self._pump, args=(job,), daemon=True).start()
        return job_id

    def status(self, job_id):
        with self.lock:
            job = self.jobs.get(job_id)
            if job is None:
                return None
            return {key: value for key, value in job.items() if not key.startswith("_")}

    def cancel(self, job_id):
        with self.lock:
            job = self.jobs.get(job_id)
            if job is None:
                return False
            if job["state"] in ("queued", "running"):
                job["state"] = "cancelled"
                job["stage"] = "отменено"
                process = job.get("_process")
        if process is not None and process.is_alive():
            process.terminate()
        return True

    def _trim(self):
        if len(self.jobs) <= MAX_JOBS:
            return
        oldest = sorted(self.jobs.values(), key=lambda item: item["created"])[: len(self.jobs) - MAX_JOBS]
        for item in oldest:
            self.jobs.pop(item["id"], None)

    def _pump(self, job):
        events = job["_events"]
        process = job.get("_process")
        with self.lock:
            if job["state"] != "cancelled":
                job["state"] = "running"
        last_event = time.time()
        while True:
            try:
                message = events.get(timeout=5)
            except queue.Empty:
                if process is not None and not process.is_alive():
                    self._finish(job, error="процесс расшифровки завершился без результата")
                    return
                if time.time() - last_event > INACTIVITY_SECONDS:
                    self._finish(job, error="нет ответа дольше %d минут"
                                 % (INACTIVITY_SECONDS // 60))
                    return
                continue
            last_event = time.time()
            finished = message.pop("finished", False)
            with self.lock:
                if job["state"] == "cancelled":
                    if finished:
                        return
                    continue
                if "error" in message:
                    job["state"] = "error"
                    job["stage"] = "ошибка"
                    job["error"] = message["error"]
                if "result" in message:
                    job["result"] = message["result"]
                for key, value in message.items():
                    if key in ("stage", "progress", "warning", "speakers",
                               "segments_total", "duration"):
                        job[key] = value
                if finished:
                    if job["state"] == "running":
                        job["state"] = "done"
                        job["stage"] = "готово"
                        job["progress"] = 100
                    return

    def _finish(self, job, error=None):
        with self.lock:
            if job["state"] in ("done", "error", "cancelled"):
                return
            job["state"] = "error" if error else "done"
            job["stage"] = "ошибка" if error else "готово"
            if error:
                job["error"] = error
