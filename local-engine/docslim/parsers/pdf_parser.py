"""Hybrid PDF and standalone image parser with selective WinRT OCR."""

from __future__ import annotations

import fitz

from ..ir import ConvertOptions, DocBlock, DocIR, HeadingBlock, ParagraphBlock, SectionBlock
from ..ocr import ocr_image_bytes
from . import ParseResult

IMAGE_EXTENSIONS = frozenset({".png", ".jpg", ".jpeg", ".webp", ".tif", ".tiff", ".bmp"})
_MIN_TEXT_CHARS_FOR_NATIVE_PAGE = 20


def parse_image_bytes(filename: str, data: bytes, opts: ConvertOptions) -> ParseResult:
    """Run WinRT OCR on a standalone image file."""
    del opts  # Reserved for future image options
    text = ocr_image_bytes(data).strip()
    blocks: list[DocBlock] = []
    warning: str | None = None
    if text:
        blocks.append(ParagraphBlock(text=text))
    else:
        warning = "No text detected in image by OCR"

    ir = DocIR(
        blocks=blocks,
        meta={"source": filename, "ocr_pages": 1},
        raw_text=text or None,
    )
    return ParseResult(ir=ir, ocr_pages=1, warning=warning)


def parse_pdf_bytes(filename: str, data: bytes, opts: ConvertOptions) -> ParseResult:
    """Parse PDF with hybrid OCR: only rasterize and OCR scanned pages."""
    del opts
    doc = fitz.open(stream=data, filetype="pdf")
    try:
        if doc.needs_pass:
            raise ValueError("PDF is password-protected")

        page_count = len(doc)
        if page_count == 0:
            return ParseResult(
                ir=DocIR(blocks=[], meta={"source": filename, "pages": 0}),
                ocr_pages=0,
                warning="PDF contains no pages",
            )

        blocks: list[DocBlock] = []
        raw_chunks: list[str] = []
        ocr_pages = 0
        empty_ocr_pages = 0

        for idx in range(page_count):
            page = doc[idx]
            native_text = (page.get_text("text") or "").strip()
            non_ws_count = len("".join(native_text.split()))
            page_text = native_text

            if non_ws_count < _MIN_TEXT_CHARS_FOR_NATIVE_PAGE and page.get_images():
                pix = page.get_pixmap(dpi=200)
                png_bytes = pix.tobytes("png")
                ocr_text = ocr_image_bytes(png_bytes).strip()
                ocr_pages += 1
                if ocr_text:
                    page_text = f"{native_text}\n{ocr_text}".strip() if native_text else ocr_text
                elif not native_text:
                    empty_ocr_pages += 1

            if page_text:
                raw_chunks.append(page_text)
                if page_count > 1:
                    blocks.append(
                        SectionBlock(
                            title=f"Page {idx + 1}",
                            blocks=[ParagraphBlock(text=page_text)],
                        )
                    )
                else:
                    blocks.append(ParagraphBlock(text=page_text))

        metadata = doc.metadata or {}
        meta = {
            "source": filename,
            "title": metadata.get("title") or None,
            "author": metadata.get("author") or None,
            "pages": page_count,
            "ocr_pages": ocr_pages if ocr_pages > 0 else None,
        }

        warning: str | None = None
        if not blocks:
            warning = "No extractable text found in PDF"
        elif empty_ocr_pages > 0:
            warning = f"OCR returned no text on {empty_ocr_pages} scanned page(s)"

        raw_text = "\n\n".join(raw_chunks) if raw_chunks else None
        return ParseResult(
            ir=DocIR(blocks=blocks, meta=meta, raw_text=raw_text),
            ocr_pages=ocr_pages,
            warning=warning,
        )
    finally:
        doc.close()
