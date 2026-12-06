# -*- coding: utf-8 -*-
"""Отпечатки голоса и кластеризация для TalkerBox STT.

Наша модель ECAPA (Common Voice ru, CC0) вместо TitaNet:
вход — волна 16 кГц float32, выход — нормированный вектор 192.
Кластеризация — средняя связь по косинусу с порогом (UPGMA).
"""

import numpy as np

SAMPLE_RATE = 16000
DEFAULT_THRESHOLD = 0.44
MIN_SECONDS = 0.3


class EcapaEngine:
    """Ленивая обёртка над ONNX-моделью отпечатков."""

    def __init__(self, model_path, threads=2):
        import onnxruntime as ort

        options = ort.SessionOptions()
        options.intra_op_num_threads = max(1, int(threads))
        options.inter_op_num_threads = 1
        self.session = ort.InferenceSession(
            model_path, sess_options=options, providers=["CPUExecutionProvider"])

    def embed(self, audio, start, end):
        """Вектор для куска [start, end) секунд."""
        left = max(0, int(float(start) * SAMPLE_RATE))
        right = min(audio.size, int(float(end) * SAMPLE_RATE))
        piece = audio[left:right]
        if piece.size < int(MIN_SECONDS * SAMPLE_RATE):
            pad = int(MIN_SECONDS * SAMPLE_RATE) - piece.size
            piece = np.pad(piece, (0, pad))
        piece = np.asarray(piece, dtype=np.float32)
        output = self.session.run(None, {"wave": piece[None, :]})[0][0]
        return output.astype(np.float32)


def _cosine_distance(matrix):
    normalized = matrix / (np.linalg.norm(matrix, axis=1, keepdims=True) + 1e-9)
    return 1.0 - normalized @ normalized.T


def _agglomerate(distance, num_clusters, threshold):
    """UPGMA: сливаем ближайшие кластеры, пока не достигнем k или порога."""
    count = distance.shape[0]
    sizes = np.ones(count, dtype=np.float64)
    active = list(range(count))
    labels = np.arange(count)

    while len(active) > 1:
        best = None
        for i in range(len(active)):
            for j in range(i + 1, len(active)):
                value = distance[active[i], active[j]]
                if best is None or value < best[0]:
                    best = (value, i, j)
        value, i, j = best
        if num_clusters <= 0 and value >= threshold:
            break
        if num_clusters > 0 and len(active) <= num_clusters:
            break

        left, right = active[i], active[j]
        total = sizes[left] + sizes[right]
        # расстояние до нового кластера — средневзвешенное (средняя связь)
        merged = (distance[left] * sizes[left] + distance[right] * sizes[right]) / total
        distance[left, :] = merged
        distance[:, left] = merged
        distance[left, left] = 0.0
        sizes[left] = total
        sizes[right] = 0.0
        labels[labels == labels[right]] = labels[left]
        active.pop(j)

    _, compact = np.unique(labels, return_inverse=True)
    return compact


def rediarize(model_path, samples, segments, num_speakers, threshold, threads=2):
    """Пересчитать спикеров по готовым границам сегментов.

    segments — список словарей с start/end (границы из pyannote).
    Возвращает те же сегменты с новыми номерами спикеров.
    """
    if not segments:
        return segments
    engine = EcapaEngine(model_path, threads=threads)
    audio = np.asarray(samples, dtype=np.float32) / 32768.0
    vectors = np.vstack([engine.embed(audio, seg["start"], seg["end"]) for seg in segments])
    if len(segments) == 1:
        return [dict(segments[0], speaker=0)]

    distance = _cosine_distance(vectors)
    np.fill_diagonal(distance, 0.0)
    labels = _agglomerate(distance, int(num_speakers), float(threshold))

    result = []
    for seg, label in zip(segments, labels):
        result.append({"start": float(seg["start"]), "end": float(seg["end"]),
                       "speaker": int(label)})
    return result
