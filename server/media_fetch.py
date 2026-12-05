# -*- coding: utf-8 -*-
"""Звук по ссылке: YouTube, Rutube и другие площадки, которые умеет yt-dlp.

Логика взята из Voice Studio: если указан диапазон — сначала пробуем скачать
только фрагмент (download_ranges + --force-keyframes-at-cuts); если сайт этого
не умеет — качаем целиком и режем ffmpeg.
"""
import os
import re
import subprocess

SAMPLE_RATE = 16000


def parse_time(text):
    """«05:00», «1:05:00», «300» -> секунды. Пусто -> None."""
    text = str(text or "").strip()
    if not text:
        return None
    if re.fullmatch(r"\d+(\.\d+)?", text):
        return float(text)
    parts = text.split(":")
    if not 2 <= len(parts) <= 3:
        raise ValueError("не понимаю время: %s" % text)
    try:
        numbers = [float(part) for part in parts]
    except ValueError:
        raise ValueError("не понимаю время: %s" % text)
    seconds = 0.0
    for number in numbers:
        seconds = seconds * 60 + number
    return seconds


def format_time(seconds):
    seconds = int(round(seconds))
    return "%02d:%02d:%02d" % (seconds // 3600, (seconds % 3600) // 60, seconds % 60)


def download(url, start=None, end=None, ffmpeg=None, workdir=None, progress=None):
    """Скачивает звук по ссылке. Возвращает (путь к медиафайлу, название)."""
    import yt_dlp

    os.makedirs(workdir, exist_ok=True)
    start_seconds = parse_time(start)
    end_seconds = parse_time(end)
    if start_seconds is not None and end_seconds is not None and end_seconds <= start_seconds:
        raise ValueError("конец фрагмента должен быть позже начала")

    def report(text):
        if progress:
            progress(text)

    base = {
        "format": "bestaudio/best",
        "outtmpl": os.path.join(workdir, "%(id)s.%(ext)s"),
        "noplaylist": True,
        "quiet": True,
        "no_warnings": True,
        "noprogress": True,
        "retries": 3,
        "socket_timeout": 30,
    }
    if ffmpeg:
        # yt-dlp ищет ffmpeg и ffprobe в папке — передаём каталог, а не файл
        base["ffmpeg_location"] = os.path.dirname(ffmpeg) if os.path.isfile(ffmpeg) else ffmpeg

    # 1. пробуем только фрагмент
    if start_seconds is not None or end_seconds is not None:
        begin = start_seconds or 0.0
        finish = end_seconds if end_seconds is not None else float("inf")
        options = dict(base)
        options["download_ranges"] = lambda info, ydl: [{"start_time": begin, "end_time": finish}]
        options["force_keyframes_at_cuts"] = True
        report("загрузка фрагмента %s–%s" % (format_time(begin),
                                            format_time(finish) if finish != float("inf") else "конец"))
        try:
            with yt_dlp.YoutubeDL(options) as ydl:
                info = ydl.extract_info(url, download=True)
                title = (info or {}).get("title") or ""
                path = ydl.prepare_filename(info)
            if os.path.exists(path):
                return path, title
        except Exception:
            report("фрагмент не скачался — качаю целиком")

    # 2. качаем целиком
    report("загрузка звука с видео")
    with yt_dlp.YoutubeDL(base) as ydl:
        info = ydl.extract_info(url, download=True)
        title = (info or {}).get("title") or ""
        path = ydl.prepare_filename(info)
    if not os.path.exists(path):
        raise RuntimeError("сайт не отдал аудиофайл")

    # 3. при необходимости режем локально
    if start_seconds is not None or end_seconds is not None:
        if not ffmpeg:
            raise RuntimeError("для нарезки нужен ffmpeg")
        cut = os.path.splitext(path)[0] + ".cut" + os.path.splitext(path)[1]
        begin = start_seconds or 0.0
        command = [ffmpeg, "-y", "-hide_banner", "-loglevel", "error", "-ss", format_time(begin), "-i", path]
        if end_seconds is not None:
            command += ["-t", format_time(end_seconds - begin)]
        command += ["-c", "copy", cut]
        result = subprocess.run(command, capture_output=True, text=True, encoding="utf-8", errors="replace")
        if result.returncode == 0 and os.path.exists(cut):
            report("фрагмент вырезан")
            return cut, title
    return path, title
