# -*- coding: utf-8 -*-
"""Словарь замен для Talker Voice.

Формат строки: `Правильное слово - неправильный1, неправильный2`
Замены только по целым словам и без учёта регистра, поэтому обычный текст не портится.
Файл перечитывается автоматически при изменении (перезапуск не нужен).
"""
import os
import re


class Dictionary:
    """Чтение словаря и замена слов в распознанном тексте."""

    def __init__(self, path):
        self.path = path
        self._stamp = None
        self._exact = {}

    def _reload_if_needed(self):
        try:
            stamp = os.path.getmtime(self.path)
        except OSError:
            self._stamp = None
            self._exact = {}
            return
        if stamp == self._stamp:
            return
        self._stamp = stamp
        exact = {}
        try:
            with open(self.path, "r", encoding="utf-8-sig") as fh:
                lines = fh.readlines()
        except OSError:
            lines = []
        for line in lines:
            line = line.strip()
            if not line or line.startswith("#"):
                continue
            parts = re.split(r"\s+[-–—]\s+", line, maxsplit=1)
            if len(parts) != 2:
                continue
            target = re.sub(r"\s*\([^()]*\)\s*$", "", parts[0]).strip().strip("«»\"'")
            if not target:
                continue
            for variant in re.split(r"[,;]", parts[1]):
                variant = variant.strip().strip("«»\"'() ")
                if not variant:
                    continue
                # маски больше не поддерживаются: строки со звёздочкой или тильдой пропускаем
                if "*" in variant or variant.startswith("~"):
                    continue
                exact[variant.lower()] = target
        self._exact = exact

    def apply(self, text):
        """Применить замены к тексту (точные варианты, без учёта регистра)."""
        if not text:
            return text
        self._reload_if_needed()
        if not self._exact:
            return text
        keys = sorted(self._exact, key=len, reverse=True)
        pattern = re.compile(r"(?<!\w)(?:" + "|".join(re.escape(k) for k in keys) + r")(?!\w)",
                             re.IGNORECASE)
        return pattern.sub(lambda m: self._exact.get(m.group(0).lower(), m.group(0)), text)

    @property
    def rules(self):
        self._reload_if_needed()
        return len(self._exact)
