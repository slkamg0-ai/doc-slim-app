"""DocSlim local Python engine package."""

from .ir import (
    CodeBlock,
    ConvertOptions,
    DEFAULT_CONVERT_OPTIONS,
    DocBlock,
    DocIR,
    DocMeta,
    HeadingBlock,
    ListBlock,
    ParagraphBlock,
    SectionBlock,
    TableBlock,
    TableCell,
    TableFormat,
)
from .ocr import is_winrt_ocr_available, ocr_image_bytes
from .serializer import serialize_doc_ir
from .tokens import estimate_tokens

__all__ = [
    "CodeBlock",
    "ConvertOptions",
    "DEFAULT_CONVERT_OPTIONS",
    "DocBlock",
    "DocIR",
    "DocMeta",
    "HeadingBlock",
    "ListBlock",
    "ParagraphBlock",
    "SectionBlock",
    "TableBlock",
    "TableCell",
    "TableFormat",
    "estimate_tokens",
    "is_winrt_ocr_available",
    "ocr_image_bytes",
    "serialize_doc_ir",
]
