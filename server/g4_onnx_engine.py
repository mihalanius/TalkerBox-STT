# -*- coding: utf-8 -*-
"""GigaAM-v4 в ONNX: потоковое распознавание без torch.

Внутри — только numpy, onnxruntime и sentencepiece:
- mel-спектрограмма считается на numpy (банк фильтров сохранён при экспорте,
  сверен с torchaudio: расхождение 6e-05);
- фронтенд и энкодер работают как stateful-графы (int8-энкодер ~230 МБ);
- жадное RNN-T декодирование — здесь, на numpy, состояние предиктора живёт
  всю диктовку (сброс на пакете рвёт слова);
- текст отдаётся приращениями: показанное не переписывается.
"""
import json
import os

import numpy as np
import onnxruntime as rt
from sentencepiece import SentencePieceProcessor

SAMPLE_RATE = 16000
N_FFT = 320
HOP = 160
N_MELS = 64


class GigaAMv4Onnx:
    """Потоковое распознавание GigaAM-v4 на ONNX Runtime."""

    def __init__(self, model_dir, context_ms=320, threads=4):
        self.model_dir = model_dir
        self.threads = max(1, int(threads))
        manifest_path = os.path.join(model_dir, "streaming.json")
        with open(manifest_path, "r", encoding="utf-8") as fh:
            self.manifest = json.load(fh)

        self.context_ms = int(context_ms)
        self.frame_shift_ms = float(self.manifest["frame_shift_ms"])
        self.chunk = int(round(self.context_ms / self.frame_shift_ms))
        self.factor = int(self.manifest["subsampling_factor"])
        self.packet_mel = self.chunk * self.factor     # mel-кадров на пакет

        options = rt.SessionOptions()
        options.graph_optimization_level = rt.GraphOptimizationLevel.ORT_ENABLE_ALL
        options.intra_op_num_threads = self.threads
        options.inter_op_num_threads = 1
        options.log_severity_level = 3

        def session(name):
            return rt.InferenceSession(os.path.join(model_dir, name),
                                       sess_options=options,
                                       providers=["CPUExecutionProvider"])

        int8 = os.path.join(model_dir, "rnnt_dynamic_stream_step_int8.onnx")
        self.step = session("rnnt_dynamic_stream_step_int8.onnx" if os.path.exists(int8)
                            else "rnnt_dynamic_stream_step.onnx")
        self.frontend = session("rnnt_dynamic_stream_frontend.onnx")
        self.decoder = session("rnnt_dynamic_e2e_decoder.onnx")
        self.joint = session("rnnt_dynamic_e2e_joint.onnx")

        self.sp = SentencePieceProcessor()
        self.sp.load(os.path.join(model_dir, "rnnt_dynamic_e2e_tokenizer.model"))
        self.blank = int(self.sp.get_piece_size())

        self.fbank = np.load(os.path.join(model_dir, "mel_fbank.npy")).astype(np.float32)
        self.window = (0.5 - 0.5 * np.cos(2 * np.pi * np.arange(N_FFT) / N_FFT)).astype(np.float32)

        self.front_specs = [np.array(s["shape"], dtype=np.int64) for s in self.manifest["frontend"]["states"]]
        self.cache_specs = [np.array(s["shape"], dtype=np.int64) for s in self.manifest["states"]]
        self.reset()

    # --- состояние ------------------------------------------------------
    def reset(self):
        """Новая диктовка: всё в исходное (модель остаётся загруженной)."""
        self._front = [np.zeros(tuple(s), dtype=np.float32) for s in self.front_specs]
        self._caches = [np.zeros(tuple(s), dtype=np.float32) for s in self.cache_specs]
        self._position = 0
        self._cache_valid = 0
        self._hi = np.zeros((1, 1, 320), dtype=np.float32)
        self._ci = np.zeros((1, 1, 320), dtype=np.float32)
        self._last = self.blank
        self._pred = None
        self._tokens = []
        self._published = ""
        self._samples = np.zeros(0, dtype=np.float32)   # необработанный хвост звука
        self._mel_pending = np.zeros((N_MELS, 0), dtype=np.float32)  # mel-кадры, ждущие пакета

    # --- звук -----------------------------------------------------------
    def _mel_frames(self):
        """Считает новые mel-кадры из накопленных сэмплов (сетка как у torchaudio)."""
        buf = self._samples
        if buf.size < N_FFT:
            return
        frames = 1 + (buf.size - N_FFT) // HOP
        idx = np.arange(frames)[:, None] * HOP + np.arange(N_FFT)[None, :]
        block = buf[idx] * self.window
        power = np.abs(np.fft.rfft(block, n=N_FFT, axis=1)) ** 2
        mel = np.log(np.clip(power @ self.fbank, 1e-9, 1e9)).T.astype(np.float32)
        self._samples = buf[frames * HOP:].copy()
        self._mel_pending = np.concatenate((self._mel_pending, mel), axis=1) if self._mel_pending.size else mel

    def feed(self, chunk):
        """Кусок микрофона (int16 или float32) → приращение текста (может быть пустым)."""
        if isinstance(chunk, (bytes, bytearray, memoryview)):
            chunk = np.frombuffer(chunk, dtype=np.int16)
        data = np.asarray(chunk).flatten()
        if data.dtype.kind == "f":
            data = np.clip(data, -1.0, 1.0)
        else:
            data = data.astype(np.float32) / 32768.0
        if data.size:
            self._samples = np.concatenate((self._samples, data.astype(np.float32)))
        self._mel_frames()
        delta = ""
        while self._mel_pending.shape[1] >= self.packet_mel:
            part = self._mel_pending[:, :self.packet_mel]
            self._mel_pending = self._mel_pending[:, self.packet_mel:]
            delta += self._run_packet(part)
        return delta

    def flush(self):
        """Конец диктовки: досчитывает хвост (в том числе неполный пакет)."""
        self._mel_frames()
        delta = ""
        if self._mel_pending.shape[1]:
            delta += self._run_packet(self._mel_pending, final=True)
            self._mel_pending = np.zeros((N_MELS, 0), dtype=np.float32)
        return delta

    # --- инференс -------------------------------------------------------
    def _run_packet(self, mel_part, final=False):
        real = int(mel_part.shape[1])
        # неполный пакет добиваем нулями до кратности: свёрточный фронтенд этого требует,
        # реальная длина уходит отдельно (как в эталонной реализации)
        physical = (real + self.packet_mel - 1) // self.packet_mel * self.packet_mel
        if physical > real:
            mel_part = np.pad(mel_part, ((0, 0), (0, physical - real)))
        pre, valid, *nf = self.frontend.run(None, {
            "features": mel_part[None],
            "feature_lengths": np.array([real], dtype=np.int64),
            **{("front_%d" % i): self._front[i] for i in range(len(self._front))},
        })
        self._front = nf
        out = self.step.run(None, {
            "features": pre,
            "feature_lengths": valid,
            "context_frames": np.array([self.chunk], dtype=np.int64),
            "position": np.array([self._position], dtype=np.int64),
            "cache_valid": np.array([self._cache_valid], dtype=np.int64),
            **{("cache_%d" % i): self._caches[i] for i in range(len(self._caches))},
        })
        encoded = out[0]
        enc_len = int(out[1][0])
        self._position = int(out[2][0])
        self._cache_valid = int(out[3][0])
        self._caches = out[4:]

        for t in range(enc_len):
            symbols = 0
            while symbols < 10:
                if self._pred is None:
                    res = self.decoder.run(None, {
                        "x": np.array([[self._last]], dtype=np.int64),
                        "hi": self._hi, "ci": self._ci})
                    self._pred, self._hi, self._ci = res[0], res[1], res[2]
                logits = self.joint.run(None, {
                    "enc": encoded[:, :, t:t + 1],
                    "dec": self._pred.transpose(0, 2, 1)})
                token = int(np.argmax(logits[0][0, 0, 0]))
                if token == self.blank:
                    break
                self._tokens.append(token)
                self._last = token
                self._pred = None
                symbols += 1

        text = self.sp.decode(self._tokens)
        delta = text[len(self._published):]
        self._published = text
        return delta

    def rtf_hint(self):
        """Сколько потоков реально использует ORT (для лога)."""
        return self.threads

