"""Unified document conversion dispatcher and path filtering."""

from __future__ import annotations

from pathlib import Path

from .ir import ConvertOptions, DEFAULT_CONVERT_OPTIONS
from .parsers import ParseResult
from .parsers.hwp_parser import parse_hwp_bytes, parse_hwpx_bytes
from .parsers.office_parser import (
    parse_docx_bytes,
    parse_pptx_bytes,
    parse_xls_bytes,
    parse_xlsx_bytes,
)
from .parsers.pdf_parser import IMAGE_EXTENSIONS, parse_image_bytes, parse_pdf_bytes
from .parsers.text_parser import CODE_EXTENSIONS, PLAIN_TEXT_EXTENSIONS, parse_text_bytes
from .serializer import serialize_doc_ir

IGNORED_DIR_NAMES = frozenset(
    {
        ".git",
        ".hg",
        ".svn",
        "node_modules",
        "__pycache__",
        ".pytest_cache",
        ".mypy_cache",
        ".ruff_cache",
        ".venv",
    }
)

IGNORED_FILE_NAMES = frozenset({".DS_Store", "Thumbs.db", "desktop.ini"})

TEXT_DATA_EXTENSIONS = (
    PLAIN_TEXT_EXTENSIONS
    | frozenset(CODE_EXTENSIONS.keys())
    | frozenset({".csv", ".tsv", ".json", ".jsonl", ".html", ".htm", ".eml", ".rtf", ".epub", ".ods"})
)


def is_ignored_relpath(rel_path: str) -> bool:
    """Return True if the relative path is a lock/temp/VCS/junk file that should be skipped."""
    normalized = rel_path.replace("\\", "/").strip("/")
    if not normalized:
        return True
    parts = [p for p in normalized.split("/") if p]
    if not parts:
        return True
    for seg in parts[:-1]:
        if seg in IGNORED_DIR_NAMES:
            return True
    base = parts[-1]
    if base in IGNORED_DIR_NAMES or base in IGNORED_FILE_NAMES:
        return True
    if base.startswith("~$") or base.startswith(".~lock."):
        return True
    if base.lower().endswith((".tmp", ".swp")):
        return True
    return False


def _error_result(filename: str, rel_path: str, note: str) -> dict:
    return {
        "filename": filename,
        "relative_path": rel_path,
        "status": "error",
        "status_note": note,
        "markdown": "",
        "before_tokens": 0,
        "after_tokens": 0,
        "reduction_pct": 0.0,
        "ocr_pages": 0,
    }


def _dispatch_parse(filename: str, data: bytes, opts: ConvertOptions) -> ParseResult:
    ext = Path(filename).suffix.lower()

    if ext == ".pdf":
        return parse_pdf_bytes(filename, data, opts)
    if ext in IMAGE_EXTENSIONS:
        return parse_image_bytes(filename, data, opts)
    if ext == ".hwpx":
        return parse_hwpx_bytes(filename, data, opts)
    if ext == ".hwp":
        return parse_hwp_bytes(filename, data, opts)
    if ext == ".docx":
        return parse_docx_bytes(filename, data, opts)
    if ext in (".xlsx", ".xlsm"):
        return parse_xlsx_bytes(filename, data, opts)
    if ext == ".xls":
        return parse_xls_bytes(filename, data, opts)
    if ext == ".pptx":
        return parse_pptx_bytes(filename, data, opts)
    if ext in TEXT_DATA_EXTENSIONS or Path(filename).name.lower() == ".env":
        return parse_text_bytes(filename, data, opts)

    raise ValueError(f"Unsupported file format: {ext or '(no extension)'}")


def convert_bytes(
    filename: str,
    data: bytes,
    opts: ConvertOptions | None = None,
    rel_path: str | None = None,
) -> dict:
    """Convert in-memory document bytes into optimized Markdown + token metrics."""
    effective_rel = rel_path if rel_path is not None else filename
    options = opts or DEFAULT_CONVERT_OPTIONS

    try:
        parsed = _dispatch_parse(filename, data, options)
        serialized = serialize_doc_ir(parsed.ir, options)
        status = "warning" if parsed.warning else "ok"
        return {
            "filename": filename,
            "relative_path": effective_rel,
            "status": status,
            "status_note": parsed.warning,
            "markdown": serialized["markdown"],
            "before_tokens": serialized["before_tokens"],
            "after_tokens": serialized["after_tokens"],
            "reduction_pct": serialized["reduction_pct"],
            "ocr_pages": parsed.ocr_pages,
        }
    except Exception as exc:
        return _error_result(filename, effective_rel, str(exc) or exc.__class__.__name__)


def convert_file_path(
    path: Path,
    rel_path: str,
    opts: ConvertOptions | None = None,
) -> dict:
    """Read a file strictly read-only and convert it without modifying the source."""
    file_path = Path(path)
    filename = file_path.name
    try:
        data = file_path.read_bytes()
    except Exception as exc:
        return _error_result(filename, rel_path, str(exc) or exc.__class__.__name__)
    return convert_bytes(filename, data, opts, rel_path=rel_path)
