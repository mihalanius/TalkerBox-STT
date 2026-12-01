# -*- coding: utf-8 -*-
"""Словарь замен для Talker Voice.

Формат строки: `Правильное слово - неправильный1, неправильный2`
Маски: `Time Web - ~тайм*` — звёздочка ловит любое продолжение.
Замены только по целым словам и без учёта регистра, поэтому обычный текст не портится.
Файл перечитывается автоматически при изменении (перезапуск не нужен).
"""
import os
import re


def _is_mask(key):
    return key.startswith("~") or "*" in key


def _to_regex(key):
    body = re.escape(key.lstrip("~"))
    return body.replace(r"\*", r"[\w\-]*")


class Dictionary:
    """Чтение словаря и замена слов в распознанном тексте."""

    def __init__(self, path):
        self.path = path
        self._stamp = None
        self._exact = {}
        self._masks = {}

    def _reload_if_needed(self):
        try:
            stamp = os.path.getmtime(self.path)
        except OSError:
            self._stamp = None
            self._exact, self._masks = {}, {}
            return
        if stamp == self._stamp:
            return
        self._stamp = stamp
        exact, masks = {}, {}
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
                key = variant.lower()
                (masks if _is_mask(key) else exact)[key] = target
        self._exact, self._masks = exact, masks

    def apply(self, text):
        """Применить замены к тексту (точные варианты, затем маски)."""
        if not text:
            return text
        self._reload_if_needed()
        if self._exact:
            keys = sorted(self._exact, key=len, reverse=True)
            pattern = re.compile(r"(?<!\w)(?:" + "|".join(re.escape(k) for k in keys) + r")(?!\w)",
                                 re.IGNORECASE)
            text = pattern.sub(lambda m: self._exact.get(m.group(0).lower(), m.group(0)), text)
        if self._masks:
            keys = sorted(self._masks, key=len, reverse=True)
            body = "|".join("(%s)" % _to_regex(k) for k in keys)
            pattern = re.compile(r"(?<!\w)(?:" + body + r")(?!\w)", re.IGNORECASE)

            def replace(match):
                for index, key in enumerate(keys, start=1):
                    if match.group(index):
                        return self._masks[key]
                return match.group(0)

            text = pattern.sub(replace, text)
        return text

    @property
    def rules(self):
        self._reload_if_needed()
        return len(self._exact) + len(self._masks)
