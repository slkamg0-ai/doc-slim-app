"""Deterministic token estimator matching web/src/core/tokens.ts 1:1."""

from __future__ import annotations

import math
import re

HANGUL_RE = re.compile(
    r"[\uAC00-\uD7AF\u1100-\u11FF\u3130-\u318F\uA960-\uA97F\uD7B0-\uD7FF]"
)
NON_HANGUL_TOKEN_RE = re.compile(r"[A-Za-z_]+|[0-9]+|\n|[^\sA-Za-z0-9_]+")
ASCII_WORD_RE = re.compile(r"[A-Za-z_]+")
DIGITS_RE = re.compile(r"[0-9]+")
NON_ASCII_CHAR_RE = re.compile(r"[^\x00-\x7F]")


def estimate_tokens(text: str) -> int:
    """Deterministic lightweight token estimator calibrated for mixed Korean/English/tabular text.

    Formula: math.ceil(hangul_count * 1.1 + other_word_and_symbol_tokens)
    """
    if not text:
        return 0

    normalized = text.replace("\r\n", "\n")
    hangul_count = len(HANGUL_RE.findall(normalized))

    # Replace Hangul characters with spaces so adjacent ASCII words do not merge.
    without_hangul = HANGUL_RE.sub(" ", normalized)
    tokens = NON_HANGUL_TOKEN_RE.findall(without_hangul)

    other_word_and_symbol_tokens = 0.0
    for token in tokens:
        if token == "\n":
            other_word_and_symbol_tokens += 0.5
        elif ASCII_WORD_RE.fullmatch(token):
            other_word_and_symbol_tokens += math.ceil(len(token) / 4)
        elif DIGITS_RE.fullmatch(token):
            other_word_and_symbol_tokens += math.ceil(len(token) / 3)
        else:
            non_ascii_count = len(NON_ASCII_CHAR_RE.findall(token))
            ascii_punct_count = len(token) - non_ascii_count
            other_word_and_symbol_tokens += non_ascii_count
            if ascii_punct_count > 0:
                other_word_and_symbol_tokens += math.ceil(ascii_punct_count / 3)

    return math.ceil(hangul_count * 1.1 + other_word_and_symbol_tokens)
