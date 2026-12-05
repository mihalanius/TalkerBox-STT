# -*- coding: utf-8 -*-
"""Расшифровка аудио/видеофайла движком GigaAM-v4 (ONNX) — для проверки качества и скорости.

Запуск:
    python transcribe_file.py "D:\\путь\\файл.mp4"
    python transcribe_file.py file.m4a --out result.txt --threads 4

Что делает:
  1) перекодирует вход в WAV 16 кГц/моно через ffmpeg;
  2) кормит движку куски по 320 мс;
  3) печатает статистику: длительность, время обработки, RTF, знаки, абзацы,
     долю заглавных после точки (чтобы понять, ставит ли модель пунктуацию);
  4) сохраняет полный текст рядом с файлом (или в --out).
"""
import argparse
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
import wave

HERE = os.path.dirname(os.path.abspath(__file__))
PLUGIN = os.path.dirname(HERE)
SERVER = os.path.join(PLUGIN, "server")
DEFAULT_MODEL = os.path.join(PLUGIN, "models", "GigaAM-v4-onnx")
FFMPEG_CANDIDATES = [
    os.path.join(PLUGIN, "tools", "ffmpeg.exe"),
    r"D:\OpenCode_Arhive\Voice Studio\tools\ffmpeg.exe",
    r"D:\OpenCode_Arhive\Declick_gui_v1.01_Portable\ffmpeg\ffmpeg.exe",
]

sys.path.insert(0, SERVER)
from g4_onnx_engine import GigaAMv4Onnx  # noqa: E402

SAMPLE_RATE = 16000
CONTEXT_MS = 320


def find_ffmpeg():
    for path in FFMPEG_CANDIDATES:
        if os.path.exists(path):
            return path
    found = shutil.which("ffmpeg")
    return found


def to_wav(source, target, ffmpeg):
    command = [ffmpeg, "-y", "-hide_banner", "-loglevel", "error",
               "-i", source, "-ac", "1", "-ar", str(SAMPLE_RATE),
               "-sample_fmt", "s16", target]
    subprocess.run(command, check=True)


def read_wav(path):
    with wave.open(path, "rb") as fd:
        if fd.getnchannels() != 1 or fd.getsampwidth() != 2:
            raise SystemExit("ожидался WAV 16-бит моно")
        rate = fd.getframerate()
        frames = fd.readframes(fd.getnframes())
    if rate != SAMPLE_RATE:
        raise SystemExit("ожидался WAV 16 кГц, получен %d" % rate)
    import numpy as np
    return np.frombuffer(frames, dtype="<i2")


def analyse(text):
    sentences = [s for s in re.split(r"(?<=[.!?])\s+", text.strip()) if s.strip()]
    starts_upper = sum(1 for s in sentences if s[:1].isupper())
    return {
        "символов": len(text),
        "слов": len(re.findall(r"[A-Za-zА-Яа-яЁё0-9]+", text)),
        "точек": text.count("."),
        "запятых": text.count(","),
        "вопросов": text.count("?"),
        "восклицаний": text.count("!"),
        "предложений": len(sentences),
        "с_заглавной": starts_upper,
        "абзацев_пустыми_строками": len([b for b in re.split(r"\n\s*\n", text) if b.strip()]),
    }


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("source")
    parser.add_argument("--model-dir", default=DEFAULT_MODEL)
    parser.add_argument("--threads", type=int, default=4)
    parser.add_argument("--out", default="")
    parser.add_argument("--preview", type=int, default=1500)
    args = parser.parse_args()

    if not os.path.exists(args.source):
        raise SystemExit("файл не найден: %s" % args.source)

    ffmpeg = find_ffmpeg()
    if not ffmpeg:
        raise SystemExit("не найден ffmpeg")

    workdir = tempfile.mkdtemp(prefix="tb_transcribe_")
    wav_path = os.path.join(workdir, "audio.wav")
    started = time.perf_counter()
    to_wav(args.source, wav_path, ffmpeg)
    convert_time = time.perf_counter() - started

    samples = read_wav(wav_path)
    duration = len(samples) / float(SAMPLE_RATE)

    engine = GigaAMv4Onnx(args.model_dir, CONTEXT_MS, args.threads)
    engine.reset()

    step = int(SAMPLE_RATE * CONTEXT_MS / 1000)
    text = ""
    started = time.perf_counter()
    for offset in range(0, len(samples), step):
        chunk = samples[offset:offset + step]
        text += engine.feed(chunk)
    text += engine.flush()
    elapsed = time.perf_counter() - started

    text_file = args.out or os.path.splitext(args.source)[0] + ".txt"
    with open(text_file, "w", encoding="utf-8", newline="\n") as fd:
        fd.write(text)

    stats = analyse(text)
    print(json.dumps({
        "файл": os.path.basename(args.source),
        "длительность_с": round(duration, 2),
        "конвертация_с": round(convert_time, 2),
        "обработка_с": round(elapsed, 2),
        "RTF": round(elapsed / duration, 3) if duration else None,
        "текст_сохранён": text_file,
        **stats,
    }, ensure_ascii=False, indent=2))
    print("\n--- начало текста ---\n" + text[:args.preview])
    if len(text) > args.preview:
        print("\n… (пересказ обрезан, полный текст в файле)")
    shutil.rmtree(workdir, ignore_errors=True)


if __name__ == "__main__":
    main()
