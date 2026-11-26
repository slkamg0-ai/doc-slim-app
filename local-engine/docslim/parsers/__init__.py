"""Document parsers package for DocSlim local engine."""

from __future__ import annotations

from dataclasses import dataclass

from ..ir import DocIR


@dataclass
class ParseResult:
    """Normalized output returned by every format-specific parser."""

    ir: DocIR
    ocr_pages: int = 0
    warning: str | None = None


__all__ = ["ParseResult"]
