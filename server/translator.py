# -*- coding: utf-8 -*-
"""Перевод RU→EN внутри плагина: onnxruntime + sentencepiece, без torch.

Модель: opus-mt-tc-big-zle-en (славянские → английский), INT8 ONNX.
Ленивая загрузка: сессии создаются при первом переводе и выгружаются после простоя.
"""
import json
import os
import re
import threading
import time

import numpy as np
import onnxruntime as ort
import sentencepiece as spm

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
MODEL_DIR = os.path.join(BASE_DIR, "..", "models", "translate-zle-en-int8")

PAD_ID = 61016
EOS_ID = 25565
IDLE_UNLOAD_SEC = 300        # 5 минут без работы — выгружаем модель
MAX_INPUT_CHARS = 5000
MAX_OUTPUT_TOKENS = 400


def _normalize(text: str) -> str:
    """Простейшая нормализация под Moses: пробелы, знаки препинания отдельно."""
    t = text.replace("\u00a0", " ")
    t = re.sub(r"\s+", " ", t).strip()
    t = re.sub(r"([,.!?;:%»])", r" \1", t)
    t = re.sub(r"([«])\s*", r"\1 ", t)
    t = re.sub(r"\s+([,.!?;:%])", r" \1", t)
    return re.sub(r"\s+", " ", t).strip()


class _Engine:
    def __init__(self, threads: int = 4):
        with open(os.path.join(MODEL_DIR, "vocab.json"), encoding="utf-8") as f:
            vocab = json.load(f)
        self.vocab = vocab
        self.inv_vocab = {i: t for t, i in vocab.items()}
        self.sp = spm.SentencePieceProcessor()
        self.sp.LoadFromFile(os.path.join(MODEL_DIR, "source.spm"))
        so = ort.SessionOptions()
        so.intra_op_num_threads = max(1, int(threads))
        so.inter_op_num_threads = 1
        so.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_ALL
        self.enc = ort.InferenceSession(os.path.join(MODEL_DIR, "encoder_model.onnx"), so,
                                        providers=["CPUExecutionProvider"])
        self.dec = ort.InferenceSession(os.path.join(MODEL_DIR, "decoder_model.onnx"), so,
                                        providers=["CPUExecutionProvider"])

    def translate(self, text: str) -> str:
        pieces = self.sp.EncodeAsPieces(_normalize(text))
        ids = [self.vocab.get(p, self.vocab.get("<unk>", 1)) for p in pieces]
        ids.append(EOS_ID)
        enc_in = np.array([ids], dtype=np.int64)
        mask = np.ones_like(enc_in)
        hidden = self.enc.run(None, {"input_ids": enc_in, "attention_mask": mask})[0]

        out_ids = [PAD_ID]
        for _ in range(MAX_OUTPUT_TOKENS):
            dec_in = np.array([out_ids], dtype=np.int64)
            logits = self.dec.run(None, {
                "encoder_attention_mask": mask,
                "input_ids": dec_in,
                "encoder_hidden_states": hidden,
            })[0]
            nxt = int(np.argmax(logits[0, -1]))
            if nxt == EOS_ID:
                break
            out_ids.append(nxt)

        out = "".join(self.inv_vocab.get(i, "") for i in out_ids[1:]).replace("\u2581", " ")
        out = re.sub(r"\s+", " ", out).strip()
        out = re.sub(r"\s+([,.!?;:%\)\]])", r"\1", out)
        out = re.sub(r"([\(\[])\s+", r"\1", out)
        return out


class TranslatorHolder:
    """Ленивая загрузка с выгрузкой по простою."""

    def __init__(self):
        self._engine = None
        self._last_used = 0.0
        self._lock = threading.Lock()
        self._watchdog_started = False

    @property
    def loaded(self) -> bool:
        return self._engine is not None

    def _watchdog(self):
        while True:
            time.sleep(30)
            try:
                if self._engine is not None and self._last_used and \
                        (time.time() - self._last_used) > IDLE_UNLOAD_SEC:
                    with self._lock:
                        if self._engine is not None:
                            self._engine = None
                            gc_note = "переводчик выгружен из памяти (простой)"
                            print(gc_note, flush=True)
            except Exception as e:  # noqa: BLE001
                print("translator watchdog:", e, flush=True)

    def translate(self, text: str, threads: int = 4) -> str:
        if not self._watchdog_started:
            self._watchdog_started = True
            threading.Thread(target=self._watchdog, daemon=True).start()
        with self._lock:
            if self._engine is None:
                print("translator: загрузка модели...", flush=True)
                t0 = time.time()
                self._engine = _Engine(threads=threads)
                print(f"translator: модель загружена за {time.time()-t0:.1f} с", flush=True)
            self._last_used = time.time()
            text = text[:MAX_INPUT_CHARS]
            return self._engine.translate(text)

    def unload(self):
        with self._lock:
            self._engine = None
            self._last_used = 0.0


HOLDER = TranslatorHolder()


def translate(text: str, threads: int = 4) -> str:
    return HOLDER.translate(text, threads=threads)
