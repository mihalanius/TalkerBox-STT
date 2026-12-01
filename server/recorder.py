import sounddevice as sd
import numpy as np
import queue
import threading
from logger import log

class Recorder:
    def __init__(self, sample_rate=16000, channels=1):
        self.sample_rate = sample_rate
        self.channels = channels
        self.audio_queue = queue.Queue()
        self.frames = []
        self.is_recording = False
        self.stream = None
        self.device = None   # выбранный микрофон (None = системный по умолчанию)

        # нормализация входа: тихий микрофон (или сбитый уровень в Windows) подтягиваем
        self.normalize_input = True     # включена всегда
        self.max_gain = 100.0           # максимум усиления (100x ≈ +40 dB) — для совсем тихого входа
        self.target_peak = 0.35         # желаемая амплитуда пика от полной шкалы
        self._peak_env = 0.0            # огибающая пика
        self._gain = 1.0                # текущее усиление
        self._last_gain_log = 0.0

    def _normalize(self, data):
        """Подтянуть тихий вход до нормального уровня (усиление только вверх).

        Зачем: у части пользователей микрофон тихий или сбит уровень входа в Windows.
        Распознаватель это переживает (внутри есть автоусиление), а живой стрим — нет:
        его порог речи не срабатывает. Нормализуем ОДИН раз на входе, чтобы и запись,
        и стрим получали одинаково нормальный сигнал.
        """
        if not self.normalize_input or data.size == 0:
            return data
        peak = float(np.abs(data).max())
        prev = self._peak_env
        # огибающая: вверх — сразу, вниз — медленно (чтобы не «дышать» на паузах)
        self._peak_env = peak if peak > prev else prev * 0.995 + peak * 0.005

        target = 1.0
        full = self.target_peak * 32767.0
        if 4.0 < self._peak_env < full:
            target = full / self._peak_env
        target = max(1.0, min(self.max_gain, target))

        # плавное изменение усиления (без щелчков и пампинга)
        self._gain = self._gain * 0.6 + target * 0.4
        gain = self._gain

        if gain > 1.02:
            data = np.clip(data.astype(np.int32) * gain, -32768, 32767).astype(np.int16)

        try:
            import time as _t
            now = _t.monotonic()
            if now - self._last_gain_log >= 2.0:
                self._last_gain_log = now
                log("RECORDER_GAIN",
                    f"gain={gain:.1f}x peak_in={peak:.0f} peak_env={self._peak_env:.0f}")
        except Exception:
            pass
        return data

    def callback(self, indata, frames, time, status):
        if status:
            log("RECORDER_STATUS", str(status))
        if not getattr(self, "_first_chunk_logged", True):
            self._first_chunk_logged = True
            try:
                arr = indata
                log("RECORDER_FIRST_CHUNK",
                    f"dtype={arr.dtype} shape={arr.shape} "
                    f"min={int(arr.min())} max={int(arr.max())} "
                    f"rms={float(abs(arr).mean()):.1f}")
            except Exception as e:
                log("RECORDER_FIRST_CHUNK", f"ошибка: {e}")

        chunk = self._normalize(indata.copy())
        self.audio_queue.put(chunk.copy())

        # диагностика: сравниваем RMS того, что ушло в запись, и того, что уйдёт в стрим
        try:
            import time as _t
            now = _t.monotonic()
            if now - getattr(self, "_last_rms_log", 0.0) >= 1.0:
                self._last_rms_log = now
                log("RECORDER_RMS",
                    f"queue_rms={float(abs(chunk).mean()):.1f} "
                    f"chunk_dtype={chunk.dtype} chunk_id={id(chunk)}")
        except Exception:
            pass

        # живое распознавание: копия кусочка уходит в сборщик фраз
        hook = getattr(self, "stream_hook", None)
        if hook:
            try:
                hook(chunk)
            except Exception as e:
                log("STREAM_HOOK_ERROR", str(e))

    def start(self):
        if self.stream:
            try:
                self.stream.stop()
                self.stream.close()
            except Exception:
                pass
            self.stream = None
        self.frames = []
        while not self.audio_queue.empty():
            try:
                self.audio_queue.get_nowait()
            except queue.Empty:
                break
        self.is_recording = True
        self._peak_env = 0.0
        self._gain = 1.0
        self.stream = sd.InputStream(
            samplerate=self.sample_rate,
            channels=self.channels,
            dtype='int16',
            device=self.device,
            callback=self.callback
        )
        self.stream.start()
        try:
            dev = self.stream.device if hasattr(self.stream, "device") else self.device
            info = sd.query_devices(dev if dev is not None else sd.default.device[0])
            hostapi = sd.query_hostapis(info.get("hostapi", 0)).get("name", "?")
            log("RECORDER_DEVICE",
                f"idx={dev} name={info.get('name')!r} hostapi={hostapi!r} "
                f"native_rate={info.get('default_samplerate')} "
                f"in_ch={info.get('max_input_channels')} "
                f"stream_rate={self.stream.samplerate} stream_ch={self.stream.channels}")
        except Exception as e:
            log("RECORDER_DEVICE", f"не удалось получить инфо: {e}")
        self._first_chunk_logged = False
        log("RECORDER_STARTED", f"rate={self.sample_rate}")

    def stop(self):
        self.is_recording = False
        if self.stream:
            try:
                self.stream.stop()
                self.stream.close()
            except Exception:
                pass
            self.stream = None
        audio = self.get_audio()
        log("RECORDER_STOPPED", f"frames={len(audio)}")
        return audio

    def get_level(self):
        items = []
        while not self.audio_queue.empty():
            try:
                items.append(self.audio_queue.get_nowait())
            except queue.Empty:
                break
        if items:
            # важно: звук НЕ теряем — он идёт в общий буфер записи
            self.frames.extend(items)
            audio = np.concatenate(items, axis=0)
            return float(np.abs(audio).mean()) / 32768.0
        return 0.0

    def get_audio(self):
        while not self.audio_queue.empty():
            try:
                self.frames.append(self.audio_queue.get_nowait())
            except queue.Empty:
                break
        if self.frames:
            return np.concatenate(self.frames, axis=0)
        return np.array([], dtype=np.int16)
