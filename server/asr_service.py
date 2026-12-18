# -*- coding: utf-8 -*-
"""Сервис распознавания GigaAM-v4 для плагина DSH.

Запускается host-плагином отдельным процессом. Внутри — только numpy,
onnxruntime и sentencepiece (torch не нужен), модель — локальная копия рядом.

HTTP:
    GET  /health      → состояние и загрузка модели
    POST /transcribe  → тело запроса = WAV, ответ {"text": "..."}   (для инструмента агента)

WebSocket /stream (JSON-строки в обе стороны):
    клиент → сервис: {"cmd": "start"} | {"cmd": "stop"} | {"cmd": "cancel"} | {"cmd": "ping"}
    сервис → клиент: {"type": "started"|"partial"|"final"|"level"|"error", ...}
        partial/final несут "text" — ВЕСЬ текст диктовки нарастающим итогом
        level несёт "value" 0..1 — уровень для индикатора кнопки
"""
import argparse
import asyncio
import gc
import tempfile
import json
import os
import queue
import shutil
import subprocess
import re
import sys
import threading
import time
import wave

import numpy as np

from transcribe_job import JobManager
from translator import HOLDER as TRANSLATOR, translate as translate_text

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
DIARIZATION_DIR = os.path.join(BASE_DIR, "..", "models", "diarization")
DEFAULT_MODEL = os.path.join(BASE_DIR, "..", "models", "GigaAM-v4-onnx")
SAMPLE_RATE = 16000
# Хвостовое удержание записи: сколько ещё писать после отпускания клавиши,
# чтобы тихое окончание слова успело попасть в модель (см. задачу «алгоритм конца фразы»).
TAIL_HANGOVER_SEC = float(os.environ.get("ASR_TAIL_SEC", "0.5"))
BLOCK = 1600                 # 100 мс
IDLE_UNLOAD_SEC = 600        # выгрузить модель после 10 минут без работы

sys.path.insert(0, BASE_DIR)
from g4_onnx_engine import GigaAMv4Onnx   # noqa: E402
from vocab import Dictionary               # noqa: E402

MIC_FILE = os.path.join(BASE_DIR, "mic.json")
MIC_STATE = {"device": None, "source": "mic"}  # источник: mic | system (WASAPI loopback)
RECORDING = {"on": False}             # идёт ли диктовка (для выгрузки модели)
MIC_STORED = {"name": None, "source": "mic"}   # имя и источник из mic.json
MIC_LOCK = threading.Lock()
SYSTEM_ENDPOINT_MAP = {}              # ключ sys:<id> -> отображаемое имя


def normalize_name(name):
    """Имя устройства без хвостов вида " - Input" и лишних пробелов, в нижнем регистре."""
    text = str(name or "").strip().lower()
    for suffix in (" - input", " (input)", " input"):
        if text.endswith(suffix):
            text = text[: -len(suffix)].strip()
    return " ".join(text.split())


def resolve_by_name(name):
    """Ищет рабочее устройство с таким именем: точное совпадение, затем вхождение."""
    try:
        import sounddevice as sd
        devices = list(sd.query_devices())
        target = normalize_name(name)
        if not target:
            return None

        def openable(index):
            try:
                sd.check_input_settings(device=index, samplerate=SAMPLE_RATE, channels=1, dtype="int16")
                return True
            except Exception:
                return False

        inputs = [(idx, normalize_name(dev.get("name", "")))
                  for idx, dev in enumerate(devices)
                  if dev.get("max_input_channels", 0) > 0]

        for idx, dev_name in inputs:
            if dev_name == target and openable(idx):
                return idx
        for idx, dev_name in inputs:
            if (dev_name.startswith(target) or target.startswith(dev_name)) and openable(idx):
                return idx
        for idx, dev_name in inputs:
            if (target in dev_name or dev_name in target) and openable(idx):
                return idx
    except Exception:
        pass
    return None


def load_mic_choice():
    """Возвращает (устройство, сохранённое имя, найдено_ли, источник).

    Если в файле есть имя, но такого устройства сейчас нет — НЕ подставляем старый индекс
    (после перезапуска под ним оказывается другой микрофон). Пусть вызывающий возьмёт рабочее.
    """
    try:
        if os.path.exists(MIC_FILE):
            with open(MIC_FILE, "r", encoding="utf-8") as f:
                data = json.load(f)
            source = str(data.get("source") or "mic").strip().lower()
            if source not in ("mic", "system"):
                source = "mic"
            name = str(data.get("name") or "").strip() or None
            if name:
                if source == "system":
                    resolved = "sys:auto"
                else:
                    resolved = resolve_by_name(name)
                return (resolved, name, resolved is not None, source)
            value = data.get("device")
            if value is not None and str(value).strip() != "":
                if source == "system":
                    return ("sys:auto", None, True, source)
                device = int(value) if str(value).isdigit() else str(value)
                return (device, None, True, source)
    except Exception:
        pass
    return (None, None, False, "mic")


def save_mic_choice(value, name=None, source=None):
    try:
        payload = {"device": value}
        src = str(source or "mic").strip().lower()
        if src not in ("mic", "system"):
            src = "mic"
        payload["source"] = src
        if name:
            payload["name"] = name
        with open(MIC_FILE, "w", encoding="utf-8") as f:
            json.dump(payload, f, ensure_ascii=False, indent=2)
    except Exception as exc:
        print("MIC_SAVE_ERROR %s" % exc, flush=True)


ENDPOINT_MAP = {}   # отображаемый индекс -> индекс устройства, пригодного для записи на 16 кГц


def _clean_name(name):
    clean = str(name or "").strip()
    for suffix in (" - Input", " (Input)", " input"):
        if clean.lower().endswith(suffix.lower()):
            clean = clean[: -len(suffix)].strip()
    return clean


def _recordable_index(name, all_devices, hostapis):
    """Ищет устройство с тем же именем, которое реально открывается на 16 кГц."""
    import sounddevice as sd

    target = _clean_name(name).lower()
    candidates = []
    for idx, dev in enumerate(all_devices):
        if dev.get("max_input_channels", 0) <= 0:
            continue
        if _clean_name(dev.get("name", "")).lower() != target:
            continue
        api = hostapis[dev.get("hostapi", 0)].get("name", "")
        # MME/DirectSound умеют ресемплинг на 16 кГц, WASAPI — часто нет
        prio = 0 if "mme" in api.lower() else (1 if "directsound" in api.lower() else 2)
        candidates.append((prio, idx))

    for _, idx in sorted(candidates):
        try:
            sd.check_input_settings(device=idx, samplerate=SAMPLE_RATE, channels=1, dtype="int16")
            return idx
        except Exception:
            continue
    return None


def list_input_devices():
    """Три «виндовых» микрофона: только WASAPI-эндпоинты, без дублей и виртуальных."""
    import sounddevice as sd

    hostapis = sd.query_hostapis()
    wasapi = None
    for i, api in enumerate(hostapis):
        if "wasapi" in str(api.get("name", "")).lower():
            wasapi = i
            break

    all_devices = list(sd.query_devices())
    try:
        default_in = sd.default.device[0]
        default_name = _clean_name(all_devices[default_in].get("name", "")).lower()
    except Exception:
        default_in, default_name = None, ""

    skip_words = ("переназначение", "sound mapper", "stereo mix", "стерео микшер",
                  "what u hear", "loopback", "virtual", "виртуальн",
                  "первичный драйвер", "primary sound")

    result = []
    seen = set()
    ENDPOINT_MAP.clear()

    for idx, dev in enumerate(all_devices):
        if dev.get("max_input_channels", 0) <= 0:
            continue
        name = _clean_name(dev.get("name", ""))
        if not name:
            continue
        low = name.lower()
        if any(w in low for w in skip_words):
            continue
        if low in seen:
            continue
        rec = _recordable_index(name, all_devices, hostapis)
        if rec is None:
            continue
        seen.add(low)
        ENDPOINT_MAP[rec] = name
        result.append({
            "index": rec,
            "name": name,
            "channels": dev.get("max_input_channels"),
            "default": (idx == default_in) or (default_name != "" and low in default_name),
            "source": "mic",
            "kind": "mic",
        })
    return result


def list_loopback_devices():
    """Выходные устройства Windows как WASAPI-loopback-источники (soundcard)."""
    SYSTEM_ENDPOINT_MAP.clear()
    try:
        import soundcard as sc
        default = sc.default_speaker()
        default_id = str(getattr(default, "id", "") or "")
        result = []
        mic = sc.get_microphone(str(getattr(default, "id", "") or ""), include_loopback=True)
        if mic is not None:
            key = "sys:auto"
            name = "Системный звук Windows"
            SYSTEM_ENDPOINT_MAP[key] = name
            result.append({
                "index": key,
                "name": name,
                "channels": int(getattr(mic, "channels", 2) or 2),
                "default": True,
                "detail": str(getattr(default, "name", "") or ""),
                "source": "system",
                "kind": "system",
            })
        return result
    except Exception as exc:
        print("LOOPBACK_LIST_ERROR %s" % exc, flush=True)
        return []


def resolve_loopback_by_name(name):
    target = normalize_name(name)
    if not target:
        return None
    for item in list_loopback_devices():
        if normalize_name(item["name"]) == target:
            return item["index"]
    return None


def pick_default_loopback():
    for item in list_loopback_devices():
        if item.get("default"):
            return item["index"]
    items = list_loopback_devices()
    return items[0]["index"] if items else None


def probe_device(device, seconds=0.6):
    """Пишет короткий фрагмент и возвращает средний уровень (0 если тишина/ошибка)."""
    import sounddevice as sd
    try:
        frames = int(SAMPLE_RATE * seconds)
        rec = sd.rec(frames, samplerate=SAMPLE_RATE, channels=1, dtype="int16", device=device)
        sd.wait()
        return float(np.abs(rec).mean())
    except Exception:
        return -1.0


def pick_best_device():
    """Выбирает входной микрофон с сигналом; приоритет — USB."""
    try:
        devices = list_input_devices()
    except Exception:
        return None
    best, best_level = None, -1.0
    for dev in devices:
        level = probe_device(dev["index"])
        bonus = 1.5 if "usb" in dev["name"].lower() else 0.0
        if level > 0 and level * (1.0 + bonus) > best_level:
            best, best_level = dev["index"], level * (1.0 + bonus)
    return best


DEFAULT_DICTIONARY = os.path.join(BASE_DIR, "..", "vocabularies", "Словарь.txt")

STATE_LOCK = threading.Lock()


# ===== Знаки вопроса: правило по умолчанию =====
_QUESTION_START = (
    "что", "кто", "где", "когда", "почему", "зачем", "отчего", "куда", "откуда",
    "как", "какой", "какая", "какое", "какие", "каком", "какую", "каким",
    "сколько", "чей", "чья", "чьё", "чьи", "разве", "неужели", "правда ли",
    "можно ли", "есть ли", "будет ли", "стоит ли", "не пора ли", "а что", "а как",
    "а где", "а когда", "а почему", "а зачем", "который", "которую",
)


def _fix_questions(text: str) -> str:
    """Ставит «?» там, где по смыслу вопрос: начало с вопросительного слова или «... ли»."""
    import re as _re
    src = (text or "").strip()
    if not src:
        return src
    parts = _re.split(r"(?<=[.!?…])\s+", src)
    out = []
    for part in parts:
        s = part.strip()
        if not s:
            continue
        low = s.lower().lstrip("—–-\"'«(")
        first = low.split()[0] if low.split() else ""
        first = _re.sub(r"[^а-яё]", "", first)
        is_q = False
        if low.startswith(_QUESTION_START):
            is_q = True
        elif _re.search(r"\bли\b", low):
            is_q = True
        elif first and first in ("что", "кто", "где", "когда", "почему", "зачем", "как",
                                 "какой", "какая", "какие", "сколько", "разве", "неужели",
                                 "куда", "откуда", "чей"):
            is_q = True
        if is_q:
            s = _re.sub(r"[.!?…]+$", "", s).rstrip() + "?"   # убираем любой хвост, ставим один «?»
        elif not _re.search(r"[.!?…]$", s):
            s = s + "."                                     # в конце фразы всегда должна быть точка
        out.append(s)
    res = " ".join(out).strip()
    # финальная страховка: текст не должен заканчиваться без знака
    if res and not _re.search(r"[.!?…]$", res):
        res = res + "."
    # заглавная буква в начале каждой фразы
    res = _re.sub(r"(^|[.!?…]\s+)([а-яё])", lambda m: m.group(1) + m.group(2).upper(), res)
    return res


class EngineHolder:
    """Ленивая загрузка модели и выгрузка по простою."""

    def __init__(self, model_dir, context_ms=320, threads=4):
        self.model_dir = model_dir
        self.context_ms = context_ms
        self.threads = threads
        self.engine = None
        self.loaded_at = 0.0
        self.last_used = time.monotonic()

    def get(self):
        with STATE_LOCK:
            if self.engine is None:
                started = time.perf_counter()
                self.engine = GigaAMv4Onnx(self.model_dir, self.context_ms, self.threads)
                self.loaded_at = time.perf_counter() - started
                print("ENGINE_LOADED %.2f s" % self.loaded_at, flush=True)
            self.last_used = time.monotonic()
            return self.engine

    def touch(self):
        self.last_used = time.monotonic()

    def release(self, reason="manual"):
        """Выгружает модель, чтобы освободить память (например, на время расшифровки)."""
        with STATE_LOCK:
            if self.engine is None:
                return False
            self.engine = None
        gc.collect()
        # Windows держит страницы в рабочем наборе даже после освобождения —
        # просим систему забрать их, чтобы диспетчер задач показал реальную цифру.
        try:
            import ctypes
            from ctypes import wintypes

            kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
            psapi = ctypes.WinDLL("psapi", use_last_error=True)
            kernel32.GetCurrentProcess.restype = wintypes.HANDLE
            psapi.EmptyWorkingSet.argtypes = [wintypes.HANDLE]
            psapi.EmptyWorkingSet.restype = wintypes.BOOL
            handle = kernel32.GetCurrentProcess()
            if not psapi.EmptyWorkingSet(handle):
                kernel32.SetProcessWorkingSetSize(handle, wintypes.SIZE_T(-1), wintypes.SIZE_T(-1))
        except Exception:
            pass
        print("ENGINE_UNLOAD %s" % reason, flush=True)
        return True

    def idle_loop(self, stop_event):
        while not stop_event.wait(30):
            with STATE_LOCK:
                if self.engine is None:
                    continue
                if time.monotonic() - self.last_used < IDLE_UNLOAD_SEC:
                    continue
                print("ENGINE_UNLOAD idle", flush=True)
                self.engine = None
            gc.collect()

    @property
    def loaded(self):
        return self.engine is not None


class Recorder:
    """Источник 16 кГц моно int16: микрофон или системный вывод (WASAPI loopback)."""

    def __init__(self, device=None, source="mic"):
        self.device = device
        self.source = str(source or "mic").lower()
        if self.source not in ("mic", "system"):
            self.source = "mic"
        self.queue = queue.Queue()
        self.stream = None
        self._system_thread = None
        self._system_stop = None
        self._gain = 1.0
        self._peak = 0.0
        self.last_chunk_at = 0.0    # когда пришёл последний кусок звука
        self.overflows = 0

    def start(self):
        self.queue = queue.Queue()
        self._gain = 1.0
        self._peak = 0.0
        self.last_chunk_at = time.monotonic()
        self.overflows = 0
        if self.source == "system":
            self._start_system()
            return

        import sounddevice as sd

        def callback(indata, frames, t, status):
            try:
                if status:
                    self.overflows += 1
                self.last_chunk_at = time.monotonic()
                self.queue.put(indata.copy())
            except Exception:
                pass

        try:
            self.stream = sd.InputStream(samplerate=SAMPLE_RATE, channels=1, dtype="int16",
                                         blocksize=BLOCK, device=self.device, callback=callback)
            self.stream.start()
        except Exception as exc:
            # сохранённое устройство недоступно (отключили, сменился индекс) — берём рабочее
            print("MIC_OPEN_ERROR %s -> авто-выбор" % exc, flush=True)
            fallback = pick_best_device()
            if fallback is None:
                raise
            self.device = fallback
            MIC_STATE["device"] = fallback
            self.stream = sd.InputStream(samplerate=SAMPLE_RATE, channels=1, dtype="int16",
                                         blocksize=BLOCK, device=fallback, callback=callback)
            self.stream.start()

    def _start_system(self):
        """WASAPI loopback выбранного устройства вывода через soundcard."""
        import soundcard as sc
        key = str(self.device or "").strip()
        if key.startswith("sys:"):
            key = key[4:]
        if not key or key == "auto":
            default = sc.default_speaker()
            key = str(getattr(default, "id", "") or "")
            self.device = "sys:auto"
        mic = None
        try:
            if key:
                mic = sc.get_microphone(key, include_loopback=True)
        except Exception:
            mic = None
        if mic is None:
            try:
                default = sc.default_speaker()
                key = str(getattr(default, "id", "") or "")
                self.device = "sys:auto"
                MIC_STATE["device"] = "sys:auto"
                MIC_STATE["source"] = "system"
                mic = sc.get_microphone(key, include_loopback=True)
            except Exception:
                mic = None
        if mic is None:
            raise RuntimeError("не найдено устройство вывода для WASAPI loopback")

        self._system_stop = threading.Event()
        self._system_thread = threading.Thread(target=self._system_loop, args=(mic, self._system_stop), daemon=True)
        self._system_thread.start()

    def _system_loop(self, mic, stop_event):
        try:
            with mic.recorder(samplerate=SAMPLE_RATE, channels=1, blocksize=BLOCK) as rec:
                while not stop_event.is_set():
                    data = rec.record(BLOCK)
                    arr = np.asarray(data)
                    if arr.ndim > 1:
                        arr = arr.mean(axis=1)
                    pcm = np.clip(arr.astype(np.float32) * 32768.0, -32768, 32767).astype(np.int16)
                    self.last_chunk_at = time.monotonic()
                    self.queue.put(pcm)
        except Exception as exc:
            print("LOOPBACK_READ_ERROR %s" % exc, flush=True)

    def stop(self):
        if self._system_stop is not None:
            self._system_stop.set()
        if self._system_thread is not None:
            self._system_thread.join(timeout=2.0)
            self._system_thread = None
            self._system_stop = None
        if self.stream is not None:
            try:
                self.stream.stop()
                self.stream.close()
            except Exception:
                pass
            self.stream = None

    def restart(self):
        """Поток мог умереть (сон USB, смена устройства) — поднимаем заново."""
        self.stop()
        self.start()

    def read(self, timeout=0.2):
        try:
            return self.queue.get(timeout=timeout)
        except queue.Empty:
            return None

    def normalize(self, chunk):
        """Тихий микрофон подтягиваем по пику (быстрый подъём, медленный спад, до 100x)."""
        data = chunk.astype(np.float32)
        peak = float(np.abs(data).max()) if data.size else 0.0
        self._peak = max(peak, self._peak * 0.995)
        if self._peak < 4.0:
            target = 1.0
        else:
            target = min(100.0, 11000.0 / self._peak)
        self._gain += (target - self._gain) * (0.35 if target > self._gain else 0.05)
        out = np.clip(data * self._gain, -32768, 32767).astype(np.int16)
        return out


def read_wav_bytes(raw):
    """WAV из байтов → int16 mono 16 кГц."""
    import io

    with wave.open(io.BytesIO(raw), "rb") as w:
        channels, width, rate, frames = (w.getnchannels(), w.getsampwidth(),
                                         w.getframerate(), w.getnframes())
        data = w.readframes(frames)
    if width == 2:
        audio = np.frombuffer(data, dtype=np.int16)
    elif width == 3:
        b = np.frombuffer(data, dtype=np.uint8).reshape(-1, 3)
        ints = (b[:, 0].astype(np.int32) | (b[:, 1].astype(np.int32) << 8)
                | (b[:, 2].astype(np.int32) << 16))
        ints = np.where(ints >= 1 << 23, ints - (1 << 24), ints)
        audio = (ints >> 8).astype(np.int16)
    else:
        audio = (np.frombuffer(data, dtype=np.int32) >> 16).astype(np.int16)
    if channels > 1:
        audio = audio.reshape(-1, channels).mean(axis=1).astype(np.int16)
    if rate != SAMPLE_RATE:
        count = int(round(len(audio) * SAMPLE_RATE / rate))
        audio = np.interp(np.linspace(0, len(audio) - 1, count),
                          np.arange(len(audio)), audio).astype(np.int16)
    return audio


MIC_PAGE = """<!doctype html>
<html lang="ru"><head><meta charset="utf-8"><title>TalkerBox STT — источник звука</title>
<style>
 body { font-family: 'Segoe UI', sans-serif; background:#f3f4f6; color:#1f2430; margin:0; padding:32px; }
 .card { max-width:720px; margin:0 auto; background:#fff; border:1px solid #d9dde5; border-radius:14px; padding:24px; }
 h1 { font-size:20px; margin:0 0 6px; }
 p { color:#67708a; font-size:13px; margin:0 0 18px; }
 label { display:flex; gap:10px; align-items:center; padding:10px 12px; border:1px solid #e3e6ee; border-radius:10px; margin-bottom:8px; cursor:pointer; }
 label:hover { background:#f7f8fb; }
 .name { font-weight:600; font-size:14px; }
 .meta { color:#8890a6; font-size:12px; }
 button { background:#2f6fed; color:#fff; border:0; border-radius:9px; padding:10px 18px; font-size:14px; cursor:pointer; }
 button:hover { filter:brightness(1.08); }
 #status { margin-left:12px; font-size:13px; color:#3a7d44; }
</style></head><body>
<div class="card">
 <h1>Источник звука плагина TalkerBox STT</h1>
 <p>Микрофон или системный вывод Windows (WASAPI loopback). Выбранное устройство используется всегда, независимо от того, что Windows назначила по умолчанию.</p>
 <div id="list">загрузка…</div>
 <div style="margin-top:18px"><button onclick="save()">Сохранить</button><span id="status"></span></div>
</div>
<script>
let devices = [], current = null;
async function load() {
  const r = await fetch('/devices'); const d = await r.json();
  devices = d.devices || []; current = d.current;
  const box = document.getElementById('list');
      if (!devices.length) { box.textContent = 'Источники звука не найдены'; return; }
  box.innerHTML = devices.map(x => `
    <label>
      <input type="radio" name="mic" value="${x.index}" ${String(x.index) === String(current) ? 'checked' : ''}>
      <span><span class="name">${x.name || 'Устройство ' + x.index}</span><br>
      <span class="meta">индекс ${x.index} · каналов ${x.channels}${x.default ? ' · по умолчанию в Windows' : ''}</span></span>
    </label>`).join('');
}
async function save() {
  const el = document.querySelector('input[name=mic]:checked');
  if (!el) return;
      const r = await fetch('/mic', { method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify({ device: el.value }) });
  const d = await r.json();
  document.getElementById('status').textContent = d.ok ? 'сохранено: ' + d.device : 'ошибка';
}
load();
</script></body></html>"""

def ask_save_path(default_name):
    """Стандартный диалог «Сохранить как» Windows. Пустая строка — отмена.

    Кириллица передаётся через файл в UTF-8: консоль PowerShell её портит.
    """
    if not hasattr(os, "startfile"):
        return ""
    workdir = tempfile.mkdtemp(prefix="tb_save_")
    script_path = os.path.join(workdir, "dialog.ps1")
    result_path = os.path.join(workdir, "result.txt")
    script = """$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
$dialog = New-Object System.Windows.Forms.SaveFileDialog
$dialog.Filter = 'MP3 (*.mp3)|*.mp3'
$dialog.Title = 'Сохранить в MP3'
$dialog.FileName = $env:TALKER_DEFAULT_NAME
$dialog.OverwritePrompt = $true
if ($dialog.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) {
  [System.IO.File]::WriteAllText($env:TALKER_RESULT_FILE, $dialog.FileName,
    (New-Object System.Text.UTF8Encoding($false)))
}
"""
    try:
        with open(script_path, "w", encoding="utf-8-sig", newline="\n") as fd:
            fd.write(script)
        env = dict(os.environ)
        env["TALKER_DEFAULT_NAME"] = default_name
        env["TALKER_RESULT_FILE"] = result_path
        subprocess.run(
            ["powershell", "-NoProfile", "-STA", "-ExecutionPolicy", "Bypass", "-File", script_path],
            capture_output=True, timeout=600, env=env)
        if os.path.exists(result_path):
            with open(result_path, "r", encoding="utf-8") as fd:
                return fd.read().strip()
    except Exception:
        pass
    finally:
        shutil.rmtree(workdir, ignore_errors=True)
    return ""


def build_app(holder, get_device, dictionary_path, model_dir=None):
    from fastapi import FastAPI, Request, WebSocket
    from fastapi.responses import HTMLResponse
    from fastapi.middleware.cors import CORSMiddleware
    from fastapi.responses import JSONResponse

    app = FastAPI(title="Talker Voice service")
    app.add_middleware(
        CORSMiddleware,
        allow_origins=["*"],      # локальный сервис: страница DSH ходит к нему кросс-доменно
        allow_methods=["*"],
        allow_headers=["*"],
    )
    dictionary = Dictionary(dictionary_path)

    @app.post("/dictionary")
    async def add_dictionary(request: Request):
        """Дописать правило в словарь: {"target": "JSON", "variants": ["джисон"]}."""
        try:
            payload = await request.json()
        except Exception:
            return JSONResponse({"error": "ожидался JSON"}, status_code=400)
        target = str(payload.get("target") or "").strip().strip("«»\"'")
        variants = [str(v).strip().strip("«»\"'") for v in (payload.get("variants") or [])]
        variants = [v for v in variants if v]
        if not target or not variants:
            return JSONResponse({"error": "нужны правильное слово и вариант"}, status_code=400)
        line = "%s - %s" % (target, ", ".join(variants))
        try:
            with open(dictionary_path, "r", encoding="utf-8-sig") as fh:
                existing_lines = fh.read().splitlines()
        except OSError:
            existing_lines = []

        # если такое правильное слово уже есть строкой — дописываем варианты в неё,
        # а не плодим вторую строку с тем же словом
        target_key = target.strip().lower()
        merged = None
        for index, raw in enumerate(existing_lines):
            stripped = raw.strip()
            if not stripped or stripped.startswith("#"):
                continue
            parts = re.split(r"\s+[-–—]\s+", stripped, maxsplit=1)
            if len(parts) != 2:
                continue
            if parts[0].strip().strip("«»\"'").lower() != target_key:
                continue
            current = [v.strip() for v in re.split(r"[,;]", parts[1]) if v.strip()]
            lowered = {v.lower() for v in current}
            added = [v for v in variants if v.lower() not in lowered]
            if not added:
                return {"ok": True, "line": stripped, "rules": dictionary.rules,
                        "duplicate": True}
            merged = "%s - %s" % (parts[0].strip(), ", ".join(current + added))
            existing_lines[index] = merged
            break

        if merged is not None:
            with open(dictionary_path, "w", encoding="utf-8", newline="\n") as fh:
                fh.write("\n".join(existing_lines) + "\n")
            print("DICT_MERGE %s" % merged, flush=True)
            return {"ok": True, "line": merged, "rules": dictionary.rules, "merged": True}

        if line.lower() in "\n".join(existing_lines).lower():
            return {"ok": True, "line": line, "rules": dictionary.rules, "duplicate": True}
        prefix = "" if not existing_lines or existing_lines[-1] == "" else "\n"
        with open(dictionary_path, "a", encoding="utf-8", newline="\n") as fh:
            fh.write(prefix + line + "\n")
        print("DICT_ADD %s" % line, flush=True)
        return {"ok": True, "line": line, "rules": dictionary.rules}

    @app.post("/translate")
    async def translate_ru_en(request: Request):
        """Перевод RU→EN для плагина (кнопка переводчика в композере)."""
        try:
            data = await request.json()
        except Exception:  # noqa: BLE001
            data = {}
        text = str((data or {}).get("text") or "").strip()
        if not text:
            return JSONResponse({"ok": False, "error": "Пустой текст"}, status_code=400)
        threads = int((data or {}).get("threads") or 4)
        loop = asyncio.get_running_loop()
        t0 = time.time()
        try:
            en = await loop.run_in_executor(None, lambda: translate_text(text, threads=threads))
        except Exception as e:  # noqa: BLE001
            return JSONResponse({"ok": False, "error": f"{type(e).__name__}: {e}"}, status_code=500)
        return {"ok": True, "ru": text, "en": en, "seconds": round(time.time() - t0, 2)}

    @app.post("/translate/unload")
    def translate_unload():
        TRANSLATOR.unload()
        return {"ok": True, "loaded": TRANSLATOR.loaded}

    @app.get("/translate/status")
    def translate_status():
        return {"ok": True, "loaded": TRANSLATOR.loaded}

    @app.get("/health")
    def health():
        return {"status": "ok", "engine": "loaded" if holder.loaded else "idle",
                "model": holder.model_dir, "pid": os.getpid()}

    @app.post("/transcribe")
    async def transcribe(request: Request):
        raw = await request.body()
        if not raw:
            return JSONResponse({"error": "пустое тело"}, status_code=400)
        loop = asyncio.get_running_loop()
        try:
            audio = read_wav_bytes(raw)
        except Exception as exc:
            return JSONResponse({"error": "WAV не прочитан: %s" % exc}, status_code=400)
        engine = await loop.run_in_executor(None, holder.get)
        engine.reset()
        parts = []
        for i in range(0, len(audio), BLOCK * 4):
            parts.append(engine.feed(audio[i:i + BLOCK * 4]))
        parts.append(engine.flush())
        text = _fix_questions(dictionary.apply("".join(parts).strip()))
        return {"text": text, "seconds": round(len(audio) / SAMPLE_RATE, 2)}

    warm_task = {"task": None}

    @app.post("/warm")
    async def warm():
        """Предпрогрев: модель грузится в фоне, пока пользователь ещё не начал диктовку."""
        if holder.loaded:
            return {"ok": True, "loaded": True}
        loop = asyncio.get_running_loop()
        task = warm_task.get("task")
        if task is None or task.done():
            warm_task["task"] = asyncio.ensure_future(loop.run_in_executor(None, holder.get))
        return {"ok": True, "loaded": False}

    @app.websocket("/stream")
    async def stream(ws: WebSocket):
        await ws.accept()
        loop = asyncio.get_running_loop()
        recorder = Recorder(get_device(), MIC_STATE.get("source", "mic"))
        state = {"engine": None, "raw": "", "recording": False, "reset_pending": False,
                 "peak": 0.0}
        max_pending = max(8, int(8.0 * SAMPLE_RATE / BLOCK))   # копим не больше ~8 секунд

        async def send(payload):
            try:
                await ws.send_text(json.dumps(payload, ensure_ascii=False))
            except Exception:
                pass

        async def load_engine():
            """Грузим модель в фоне и сообщаем клиенту, что можно говорить."""
            try:
                engine = await loop.run_in_executor(None, holder.get)
                engine.reset()
            except Exception as exc:
                await send({"type": "error", "text": "модель: %s" % exc})
                return
            state["engine"] = engine
            if state["recording"]:          # запись могли уже остановить
                await send({"type": "started"})

        async def pump():
            """Читает микрофон сразу; пока модель грузится — копит звук, потом отдаёт всё."""
            last_level = 0.0
            packets = 0
            restarts = 0
            audio_seconds = 0.0
            pending = []
            last_beat = time.monotonic()
            while state["recording"]:
                # Пока человек молчит, движок не выдаёт ни слова, и клиентский сторож
                # решает, что связь потеряна. Раз в 2 секунды подаём признак жизни.
                now = time.monotonic()
                if now - last_beat >= 2.0:
                    last_beat = now
                    await send({"type": "tick"})
                chunk = await loop.run_in_executor(None, recorder.read, 0.2)
                if chunk is None:
                    # поток мог замолчать (USB-микрофон, сон устройства) — поднимаем заново
                    silence = time.monotonic() - recorder.last_chunk_at
                    if silence > 2.5 and restarts < 3:
                        restarts += 1
                        print("MIC_STALL %.1f s — перезапуск потока (%d)"
                              % (silence, restarts), flush=True)
                        try:
                            await loop.run_in_executor(None, recorder.restart)
                            await send({"type": "level", "value": 0.0})
                            await send({"type": "notice",
                                        "text": "микрофон переподключён — говорите"})
                        except Exception as exc:
                            print("MIC_RESTART_ERROR %s" % exc, flush=True)
                    continue

                raw_level = float(np.abs(chunk).mean()) / 32768.0
                if raw_level > state.get("peak", 0.0):
                    state["peak"] = raw_level      # сырой уровень: нормализация его искажает
                audio = recorder.normalize(chunk)
                level = float(np.abs(audio).mean()) / 32768.0
                if level - last_level > 0.01 or last_level - level > 0.05:
                    last_level = level
                    await send({"type": "level", "value": round(min(1.0, level * 6), 3)})

                pending.append(audio)
                if len(pending) > max_pending:
                    pending.pop(0)          # защита от бесконечного буфера

                engine = state["engine"]
                if state.get("reset_pending"):
                    # Escape: начинаем распознавание с чистого листа, не закрывая микрофон
                    pending.clear()
                    state["raw"] = ""
                    if engine is not None:
                        try:
                            await loop.run_in_executor(None, engine.reset)
                        except Exception as exc:
                            print("RESET_ERROR %s" % exc, flush=True)
                    state["reset_pending"] = False
                    await send({"type": "reset-done"})

                if engine is None:
                    continue                # модель ещё греется: звук не теряется, а копится

                while pending:
                    item = pending.pop(0)
                    try:
                        delta = await loop.run_in_executor(None, engine.feed, item)
                    except Exception as exc:
                        print("FEED_ERROR %s" % exc, flush=True)
                        await send({"type": "error", "text": "распознавание: %s" % exc})
                        state["recording"] = False
                        RECORDING["on"] = False
                        return
                    packets += 1
                    audio_seconds += item.size / float(SAMPLE_RATE)
                    if delta:
                        state["raw"] += delta
                        await send({"type": "partial", "text": _fix_questions(dictionary.apply(state["raw"]))})
                    if packets % 100 == 0:
                        print("WS_STATS packets=%d audio=%.0f s text=%d restarts=%d overflows=%d"
                              % (packets, audio_seconds, len(state["raw"]), restarts,
                                 recorder.overflows), flush=True)

        pump_task = None
        load_task = None
        try:
            while True:
                raw = await ws.receive_text()
                try:
                    msg = json.loads(raw)
                except ValueError:
                    continue
                cmd = msg.get("cmd")
                if cmd == "ping":
                    await send({"type": "pong"})
                elif cmd == "start":
                    if state["recording"]:
                        await send({"type": "started"})
                        continue
                    state["raw"] = ""
                    state["peak"] = 0.0
                    try:
                        recorder.start()          # микрофон открываем СРАЗУ
                    except Exception as exc:
                        await send({"type": "error", "text": "микрофон: %s" % exc})
                        continue
                    state["recording"] = True
                    RECORDING["on"] = True
                    pump_task = asyncio.create_task(pump())
                    if holder.loaded:
                        try:
                            engine = await loop.run_in_executor(None, holder.get)
                            engine.reset()
                        except Exception as exc:
                            await send({"type": "error", "text": "модель: %s" % exc})
                            continue
                        state["engine"] = engine
                        await send({"type": "started"})
                    else:
                        await send({"type": "warming"})
                        load_task = asyncio.create_task(load_engine())
                elif cmd in ("stop", "cancel"):
                    if not state["recording"]:
                        await send({"type": "final", "text": ""})
                        continue
                    state["recording"] = False
                    RECORDING["on"] = False
                    if pump_task is not None:
                        await asyncio.gather(pump_task, return_exceptions=True)
                        pump_task = None
                    engine = state["engine"]
                    # ХВОСТОВОЕ УДЕРЖАНИЕ: после отпускания клавиши дописываем ещё TAIL_HANGOVER_SEC,
                    # чтобы окончание слова не обрезалось (лечит «вспомнил» → «вспомним»).
                    if cmd == "stop" and engine is not None and TAIL_HANGOVER_SEC > 0:
                        deadline = time.monotonic() + TAIL_HANGOVER_SEC
                        got = 0
                        while time.monotonic() < deadline:
                            chunk = await loop.run_in_executor(None, recorder.read, 0.2)
                            if chunk is None:
                                break
                            try:
                                delta = await loop.run_in_executor(
                                    None, engine.feed, recorder.normalize(chunk))
                            except Exception as exc:
                                print("TAIL_FEED_ERROR %s" % exc, flush=True)
                                break
                            got += 1
                            if delta:
                                state["raw"] += delta
                        if got:
                            print("TAIL_HANGOVER %.2f s, chunks %d" % (TAIL_HANGOVER_SEC, got), flush=True)
                    await asyncio.sleep(0.05)
                    recorder.stop()
                    if cmd == "stop" and engine is not None:
                        tail = await loop.run_in_executor(None, engine.flush)
                        if tail:
                            state["raw"] += tail
                    holder.touch()
                    words = state["raw"].split()
                    quiet = state.get("peak", 0.0) < 0.004 and len(words) <= 2
                    final_text = "" if (cmd == "cancel" or quiet) else _fix_questions(dictionary.apply(state["raw"]))
                    if quiet and state["raw"].strip():
                        print("SILENCE_DROP peak=%.5f raw=%r" % (state["peak"], state["raw"][:60]),
                              flush=True)
                    await send({"type": "final", "text": final_text})
                    state["raw"] = ""
                elif cmd == "reset":
                    # очистка на ходу: микрофон не трогаем, распознавание начнётся заново
                    if state["recording"]:
                        state["reset_pending"] = True
        except Exception:
            pass
        finally:
            state["recording"] = False
            RECORDING["on"] = False
            recorder.stop()
            for task in (pump_task, load_task):
                if task is not None and not task.done():
                    task.cancel()

    def find_ffmpeg():
        # Порядок важен для переносимой установки: сначала ffmpeg внутри плагина,
        # затем системный PATH, и только потом пути разработчика.
        candidates = [
            os.path.join(BASE_DIR, "..", "tools", "ffmpeg.exe"),
            os.path.join(BASE_DIR, "..", "tools", "ffmpeg"),
            os.path.join(BASE_DIR, "..", "..", "tools", "ffmpeg.exe"),
        ]
        for path in candidates:
            if os.path.exists(path):
                return os.path.abspath(path)
        found = shutil.which("ffmpeg")
        if found:
            return found
        for path in (r"D:\OpenCode_Arhive\Declick_gui_v1.01_Portable\ffmpeg\ffmpeg.exe",
                     r"D:\OpenCode_Arhive\Voice Studio\tools\ffmpeg.exe"):
            if os.path.exists(path):
                return path
        return None

    jobs = JobManager({
        "model_dir": model_dir or DEFAULT_MODEL,
        "seg_model": os.path.join(DIARIZATION_DIR, "model.int8.onnx"),
        "emb_model": os.path.join(DIARIZATION_DIR, "nemo_en_titanet_small.onnx"),
        "diar_engine": os.environ.get("TALKER_DIAR_ENGINE", "ecapa"),
        "ecapa_model": os.path.join(DIARIZATION_DIR, "ecapa_ru.onnx"),
        "diar_threshold": float(os.environ.get("TALKER_DIAR_THRESHOLD", "0.44")),
        "ffmpeg": find_ffmpeg(),
        "threads": 2,
        "output_dir": os.path.join(BASE_DIR, "..", "transcripts"),
        "rules_path": os.path.join(BASE_DIR, "..", "editorial", "rules.ru.json"),
        "asr_rules_path": os.path.join(BASE_DIR, "..", "editorial", "asr.ru.md"),
        "agent_path": os.path.join(BASE_DIR, "..", "docs", "AGENT.md"),
        "media_dir": os.path.join(BASE_DIR, "..", "cache", "media"),
        "media_ttl_min": 5,
    })

    @app.post("/transcribe/upload")
    async def transcribe_upload(request: Request, name: str = "", speakers: int = -1,
                                names: str = "", title: str = ""):
        suffix = os.path.splitext(name)[1] or ".bin"
        handle, path = tempfile.mkstemp(prefix="tb_upload_", suffix=suffix)
        try:
            with os.fdopen(handle, "wb") as out:
                async for chunk in request.stream():
                    out.write(chunk)
        except Exception as exc:
            return JSONResponse({"error": "не удалось сохранить файл: %s" % exc}, status_code=400)
        if os.path.getsize(path) == 0:
            os.remove(path)
            return JSONResponse({"error": "пустой файл"}, status_code=400)
        names_list = [item.strip() for item in names.split(",")] if names else []
        if not RECORDING["on"]:
            holder.release("transcribe")       # расшифровке модель диктовки не нужна
        job = jobs.submit(path, original_name=title.strip() or name or os.path.basename(path),
                          speakers=speakers, names=names_list, remove_after=True)
        return {"ok": True, "job": job}

    @app.post("/transcribe/link")
    async def transcribe_link(url: str = "", start: str = "", end: str = "",
                              speakers: int = 0, names: str = "", title: str = ""):
        if not url.startswith(("http://", "https://")):
            return JSONResponse({"error": "нужна ссылка http(s)"}, status_code=400)
        names_list = [item.strip() for item in names.split(",")] if names else []
        if not RECORDING["on"]:
            holder.release("transcribe")       # расшифровке модель диктовки не нужна
        job = jobs.submit(path=None, original_name=title.strip(),
                          speakers=speakers, names=names_list,
                          link={"url": url, "start": start, "end": end})
        return {"ok": True, "job": job}

    @app.get("/transcribe/list")
    async def transcribe_list():
        folder = os.path.join(BASE_DIR, "..", "transcripts")
        items = []
        if os.path.isdir(folder):
            for name in sorted(os.listdir(folder), reverse=True):
                full = os.path.join(folder, name)
                if not os.path.isfile(full) or not name.lower().endswith(".txt"):
                    continue
                items.append({"name": name, "path": os.path.abspath(full),
                              "size": os.path.getsize(full),
                              "modified": os.path.getmtime(full)})
        return {"folder": os.path.abspath(folder), "items": items[:50]}

    @app.post("/transcribe/reveal")
    async def transcribe_reveal(payload: dict):
        path = str(payload.get("path") or "")
        folder = os.path.dirname(os.path.abspath(path)) if path else os.path.join(BASE_DIR, "..", "transcripts")
        if not os.path.isdir(folder):
            return JSONResponse({"error": "папка не найдена"}, status_code=404)
        try:
            if hasattr(os, "startfile"):
                os.startfile(folder)
            return {"ok": True, "folder": os.path.abspath(folder)}
        except Exception as exc:
            return JSONResponse({"error": str(exc)}, status_code=500)

    @app.get("/transcribe/status")
    async def transcribe_status(id: str):
        job = jobs.status(id)
        if job is None:
            return JSONResponse({"error": "задача не найдена"}, status_code=404)
        return job

    @app.post("/transcribe/cancel")
    async def transcribe_cancel(id: str):
        return {"ok": jobs.cancel(id)}

    def trim_transcripts(folder, max_age_days=5):
        """Удаляет расшифровки старше пяти дней: свежие остаются, старые уходят."""
        if not os.path.isdir(folder):
            return
        limit = time.time() - max_age_days * 86400
        removed = 0
        for name in os.listdir(folder):
            full = os.path.join(folder, name)
            if not os.path.isfile(full):
                continue
            try:
                if os.path.getmtime(full) < limit:
                    os.remove(full)
                    removed += 1
            except OSError:
                pass
        if removed:
            print("TRANSCRIPTS_CLEAN удалено старых файлов: %d" % removed, flush=True)

    def media_janitor():
        """Удаляет скачанные файлы через 5 минут и следит за размером расшифровок."""
        folder = os.path.join(BASE_DIR, "..", "cache", "media")
        transcripts = os.path.join(BASE_DIR, "..", "transcripts")
        ttl = max(1, int(jobs.config.get("media_ttl_min", 5))) * 60
        while True:
            try:
                if os.path.isdir(folder):
                    for name in os.listdir(folder):
                        full = os.path.join(folder, name)
                        if not os.path.isdir(full):
                            continue
                        marker = os.path.join(full, "ready")
                        if not os.path.exists(marker):
                            continue
                        try:
                            if time.time() - os.path.getmtime(marker) > ttl:
                                shutil.rmtree(full, ignore_errors=True)
                        except OSError:
                            pass
            except Exception:
                pass
            try:
                trim_transcripts(transcripts)
            except Exception:
                pass
            time.sleep(60)

    threading.Thread(target=media_janitor, daemon=True).start()

    @app.post("/transcribe/save-media")
    async def transcribe_save_media(payload: dict):
        """Сохраняет скачанный оригинал или делает MP3 в папку «Загрузки»."""
        path = str(payload.get("path") or "")
        make_mp3 = bool(payload.get("mp3"))
        if not path or not os.path.exists(path):
            return JSONResponse({"error": "файл уже удалён"}, status_code=404)
        name = str(payload.get("name") or os.path.basename(path))
        base = os.path.splitext(name)[0]
        target = str(payload.get("target") or "")

        if not target:
            target = await asyncio.to_thread(ask_save_path, base + ".mp3")
            if not target:
                return {"ok": False, "cancelled": True}

        def work():
            ffmpeg = find_ffmpeg()
            if not ffmpeg:
                raise RuntimeError("нет ffmpeg")
            if make_mp3:
                subprocess.run([ffmpeg, "-y", "-hide_banner", "-loglevel", "error",
                                "-i", path, "-vn", "-ac", "2", "-b:a", "192k", target],
                               check=True, timeout=1800)
            else:
                shutil.copy2(path, target)
            return target

        try:
            saved = await asyncio.to_thread(work)
        except Exception as exc:
            return JSONResponse({"error": str(exc)[:300]}, status_code=500)
        return {"ok": True, "saved": saved}

    @app.get("/sound/done.wav")
    async def sound_done():
        from fastapi.responses import Response
        path = os.path.join(BASE_DIR, "..", "sounds", "done.wav")
        if not os.path.exists(path):
            return JSONResponse({"error": "звук не найден"}, status_code=404)
        with open(path, "rb") as fd:
            return Response(content=fd.read(), media_type="audio/wav")

    @app.get("/devices")
    async def devices():
        try:
            items = list_input_devices() + list_loopback_devices()
            current = MIC_STATE.get("device")
            return {
                "devices": items,
                "current": current,
                "current_name": ENDPOINT_MAP.get(current) or SYSTEM_ENDPOINT_MAP.get(current),
                "stored_name": MIC_STORED.get("name"),
                "source": MIC_STATE.get("source", "mic"),
            }
        except Exception as exc:
            return {"devices": [], "current": None, "error": str(exc)}

    @app.get("/mic")
    async def get_mic():
        return {"device": MIC_STATE.get("device"), "source": MIC_STATE.get("source", "mic")}

    @app.post("/mic")
    async def set_mic(payload: dict):
        value = payload.get("device")
        name = str(payload.get("name") or "").strip() or None
        source = str(payload.get("source") or "").strip().lower()
        if source not in ("mic", "system"):
            source = "system" if str(value or "").startswith("sys:") else "mic"
        if value is None or str(value).strip() == "":
            MIC_STATE["device"] = None
            source = "mic"
        else:
            if source == "system":
                MIC_STATE["device"] = "sys:auto"
            else:
                text = str(value).strip()
                MIC_STATE["device"] = int(text) if text.isdigit() else text
        if name is None:
            if source == "system":
                if not SYSTEM_ENDPOINT_MAP:
                    list_loopback_devices()
                name = SYSTEM_ENDPOINT_MAP.get(MIC_STATE["device"])
            else:
                name = ENDPOINT_MAP.get(MIC_STATE["device"])
        MIC_STATE["source"] = source
        MIC_STORED["name"] = name
        MIC_STORED["source"] = source
        save_mic_choice(MIC_STATE["device"], name, source)
        print("MIC_SET device=%s name=%s source=%s" % (MIC_STATE["device"], name, source), flush=True)
        return {"ok": True, "device": MIC_STATE["device"], "name": name, "source": source}

    @app.get("/", response_class=HTMLResponse)
    async def mic_page():
        return MIC_PAGE

    return app


def port_is_free(host, port):
    """Свободен ли порт. Важно на Windows: без SO_REUSEADDR, иначе bind «успешен» на занятом."""
    import socket

    probe = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    try:
        probe.bind((host, port))
        return True
    except OSError:
        return False
    finally:
        probe.close()


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--model-dir", default=DEFAULT_MODEL)
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=8770)
    parser.add_argument("--threads", type=int, default=4)
    parser.add_argument("--context-ms", type=int, default=320)
    parser.add_argument("--mic", default="")
    parser.add_argument("--dictionary", default=DEFAULT_DICTIONARY)
    args = parser.parse_args()

    try:
        sys.stdout.reconfigure(encoding="utf-8", errors="backslashreplace")
    except Exception:
        pass

    # Защита от второго экземпляра: иначе два сервиса делят микрофон и «глушат» друг друга
    if not port_is_free(args.host, args.port):
        print("PORT_BUSY %s:%d — уже запущен другой экземпляр сервиса. "
              "Остановите его (диспетчер задач → python.exe) или укажите другой --port."
              % (args.host, args.port), flush=True)
        return 2

    _mic = args.mic.strip()
    stored_name = None
    if _mic.isdigit():
        # индекс устройства нестабилен между запусками — привязка только по имени
        print("MIC_ARG_IGNORED индекс %s: привязка по имени из mic.json; "
              "выберите микрофон в списке под кнопкой" % _mic, flush=True)
        _mic = ""
    if _mic:
        device = _mic
        stored_name = _mic
        stored_source = "mic"
        MIC_STORED["name"] = stored_name
        MIC_STORED["source"] = stored_source
    else:
        device, stored_name, resolved, stored_source = load_mic_choice()
        MIC_STORED["name"] = stored_name
        MIC_STORED["source"] = stored_source
        if stored_name and not resolved:
            print("MIC_FALLBACK имя %r сейчас недоступно — берём рабочее устройство"
                  % stored_name, flush=True)
        elif stored_name and resolved:
            # индекс мог поменяться — переписываем файл актуальной парой
            save_mic_choice(device, stored_name, stored_source)
            print("MIC_RESOLVED %r -> индекс %s" % (stored_name, device), flush=True)
    if device is None:
        if stored_source == "system":
            device = pick_default_loopback()
        else:
            device = pick_best_device()
        if device is not None:
            print("MIC_AUTO %s" % device, flush=True)
    holder = EngineHolder(args.model_dir, args.context_ms, args.threads)
    stop_event = threading.Event()
    threading.Thread(target=holder.idle_loop, args=(stop_event,), daemon=True).start()

    MIC_STATE["device"] = device
    MIC_STATE["source"] = stored_source
    app = build_app(holder, lambda: MIC_STATE.get("device"), args.dictionary, args.model_dir)
    print("SERVICE_START http://%s:%d model=%s dict=%s (правил: %d)"
          % (args.host, args.port, args.model_dir, args.dictionary,
             Dictionary(args.dictionary).rules), flush=True)
    import uvicorn
    uvicorn.run(app, host=args.host, port=args.port, log_level="warning",
                ws_ping_interval=None, ws_ping_timeout=None)


if __name__ == "__main__":
    sys.exit(main())
