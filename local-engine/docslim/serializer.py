"""DocIR serializer matching web/src/core/serializer.ts 1:1."""

from __future__ import annotations

import json
import math
import re
from dataclasses import dataclass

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
)
from .tokens import estimate_tokens

DECORATIVE_LINE_RE = re.compile(
    r"^[ \t]*(?:={4,}|-{4,}|_{4,}|\*{4,}|~{4,})[ \t]*$",
    re.MULTILINE,
)
PDF_PAGE_MARKER_RE = re.compile(
    r"^[ \t]*(?:page\s+\d+(?:\s+of\s+\d+)?|-\s*\d+\s*-)[ \t]*$",
    re.IGNORECASE | re.MULTILINE | re.ASCII,
)
YAML_NEEDS_QUOTES_RE = re.compile(
    r"^[-?:,\[\]{}#&*!|>'\x22%@`]|:\s|\s#|\n|\r|^\s|\s$"
)
YAML_KEYWORD_RE = re.compile(r"^(?:true|false|null|~)$", re.IGNORECASE)


@dataclass
class _ExpandedTable:
    grid: list[list[str]]
    has_multi_span: bool
    is_irregular: bool
    has_multi_header_row: bool


def _normalize_cell_text(text: str) -> str:
    return re.sub(r" {2,}", " ", re.sub(r"[\t\r\n]+", " ", text)).strip()


def _clean_text_content(text: str, clean_pdf_noise: bool) -> str:
    cleaned = text.replace("\r\n", "\n")
    cleaned = DECORATIVE_LINE_RE.sub("", cleaned)
    if clean_pdf_noise:
        cleaned = PDF_PAGE_MARKER_RE.sub("", cleaned)
        cleaned = "\n".join(re.sub(r"[ \t]+$", "", line) for line in cleaned.split("\n"))
    return re.sub(r"\n{3,}", "\n\n", cleaned).strip()


def _expand_table_grid(table: TableBlock) -> _ExpandedTable:
    placed: list[list[str | None]] = []
    has_multi_span = False
    has_multi_header_row = False
    row_widths: list[int] = []

    for r, row in enumerate(table.rows):
        while len(placed) <= r:
            placed.append([])
        c = 0

        for cell in row:
            while c < len(placed[r]) and placed[r][c] is not None:
                c += 1

            rs = max(1, math.floor(cell.rowspan if cell.rowspan is not None else 1))
            cs = max(1, math.floor(cell.colspan if cell.colspan is not None else 1))
            if rs > 1 or cs > 1:
                has_multi_span = True
            if r > 0 and cell.is_header:
                has_multi_header_row = True

            normalized = _normalize_cell_text(cell.text)
            for dr in range(rs):
                target_row = r + dr
                while len(placed) <= target_row:
                    placed.append([])
                while len(placed[target_row]) < c + cs:
                    placed[target_row].append(None)
                for dc in range(cs):
                    placed[target_row][c + dc] = normalized if (dr == 0 and dc == 0) else ""
            c += cs

        row_widths.append(max(c, len(placed[r])))

    max_cols = max(row_widths) if row_widths else 0
    is_irregular = max_cols == 0 or any(width != max_cols for width in row_widths)

    grid: list[list[str]] = []
    for row_vals in placed:
        dense = [
            row_vals[col] if (col < len(row_vals) and row_vals[col] is not None) else ""
            for col in range(max_cols)
        ]
        grid.append(dense)

    return _ExpandedTable(
        grid=grid,
        has_multi_span=has_multi_span,
        is_irregular=is_irregular,
        has_multi_header_row=has_multi_header_row,
    )


def _strip_empty_rows_and_cols(grid: list[list[str]]) -> list[list[str]]:
    non_empty_rows = [row for row in grid if any(cell != "" for cell in row)]
    if not non_empty_rows:
        return []

    col_count = len(non_empty_rows[0])
    keep_cols = [c for c in range(col_count) if any(row[c] != "" for row in non_empty_rows)]
    if not keep_cols:
        return []

    return [[row[c] for c in keep_cols] for row in non_empty_rows]


def _is_toon_eligible(
    table: TableBlock,
    grid: list[list[str]],
    meta: _ExpandedTable,
) -> bool:
    if meta.has_multi_span or meta.is_irregular or meta.has_multi_header_row:
        return False
    if table.has_header is False:
        return False
    if len(grid) < 2:
        return False
    return len(grid[0]) > 0 and all(
        len(header) > 0 and not re.search(r"[{},]", header) for header in grid[0]
    )


def _render_tsv(grid: list[list[str]]) -> str:
    body = "\n".join("\t".join(row) for row in grid)
    return f"```tsv\n{body}\n```"


def _escape_markdown_cell(cell: str) -> str:
    return cell.replace("|", "\\|")


def _render_markdown_table(grid: list[list[str]]) -> str:
    if not grid:
        return ""
    header = grid[0]
    header_line = f"| {' | '.join(_escape_markdown_cell(c) for c in header)} |"
    sep_line = f"| {' | '.join('---' for _ in header)} |"
    data_lines = [
        f"| {' | '.join(_escape_markdown_cell(c) for c in row)} |" for row in grid[1:]
    ]
    return "\n".join([header_line, sep_line, *data_lines])


def _format_toon_value(value: str) -> str:
    if "," in value or '"' in value or value.startswith(" ") or value.endswith(" "):
        escaped = value.replace('"', '""')
        return f'"{escaped}"'
    return value


def _render_toon(grid: list[list[str]]) -> str:
    headers = grid[0]
    data_rows = grid[1:]
    header_line = f"table[{len(data_rows)}]{{{','.join(headers)}}}:"
    row_lines = [f"  {','.join(_format_toon_value(v) for v in row)}" for row in data_rows]
    return "\n".join([header_line, *row_lines])


def _serialize_table(table: TableBlock, opts: ConvertOptions) -> str:
    expanded = _expand_table_grid(table)
    grid = _strip_empty_rows_and_cols(expanded.grid) if opts.remove_empty_rows else expanded.grid

    if not grid:
        return ""

    if opts.table_format == "markdown":
        rendered_table = _render_markdown_table(grid)
    elif opts.table_format == "toon" and _is_toon_eligible(table, grid, expanded):
        rendered_table = _render_toon(grid)
    else:
        rendered_table = _render_tsv(grid)

    parts: list[str] = []
    if table.sheet_name:
        parts.append(f"### {table.sheet_name}")
    if table.caption:
        parts.append(f"**{table.caption}**")
    parts.append(rendered_table)
    return "\n\n".join(parts)


def _serialize_block(block: DocBlock, opts: ConvertOptions) -> str:
    if isinstance(block, HeadingBlock):
        text = _clean_text_content(block.text, opts.clean_pdf_noise)
        if not text:
            return ""
        return f"{'#' * block.level} {text}"

    if isinstance(block, ParagraphBlock):
        if block.is_speaker_note and not opts.include_speaker_notes:
            return ""
        return _clean_text_content(block.text, opts.clean_pdf_noise)

    if isinstance(block, ListBlock):
        cleaned_items = [
            item
            for raw in block.items
            if (item := _clean_text_content(raw, opts.clean_pdf_noise))
        ]
        lines = [
            f"{idx + 1}. {item}" if block.ordered else f"- {item}"
            for idx, item in enumerate(cleaned_items)
        ]
        return "\n".join(lines)

    if isinstance(block, CodeBlock):
        lang = block.language or ""
        return f"```{lang}\n{block.text.replace(chr(13) + chr(10), chr(10))}\n```"

    if isinstance(block, TableBlock):
        if block.is_hidden and not opts.include_hidden_sheets:
            return ""
        return _serialize_table(block, opts)

    if isinstance(block, SectionBlock):
        if block.is_hidden and not opts.include_hidden_sheets:
            return ""
        if block.is_speaker_note and not opts.include_speaker_notes:
            return ""
        inner = [
            rendered
            for child in block.blocks
            if (rendered := _serialize_block(child, opts))
        ]
        if block.title:
            title = _clean_text_content(block.title, opts.clean_pdf_noise)
            if title:
                inner.insert(0, f"## {title}")
        return "\n\n".join(inner)

    return ""


def _format_yaml_scalar(value: str | int | float | bool) -> str:
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, (int, float)):
        return str(value)
    if (
        value == ""
        or YAML_NEEDS_QUOTES_RE.search(value) is not None
        or YAML_KEYWORD_RE.fullmatch(value) is not None
    ):
        return json.dumps(value, ensure_ascii=False)
    return value


def _format_yaml_frontmatter(meta: DocMeta | None) -> str:
    if not meta:
        return ""
    entries = [(k, v) for k, v in meta.items() if v is not None]
    if not entries:
        return ""
    lines = [f"{key}: {_format_yaml_scalar(val)}" for key, val in entries]
    return f"---\n{chr(10).join(lines)}\n---"


def _serialize_raw_baseline_block(block: DocBlock) -> str:
    if isinstance(block, HeadingBlock):
        return f"{'#' * block.level} {block.text}"
    if isinstance(block, ParagraphBlock):
        return block.text
    if isinstance(block, ListBlock):
        return "\n".join(
            f"{idx + 1}. {item}" if block.ordered else f"- {item}"
            for idx, item in enumerate(block.items)
        )
    if isinstance(block, CodeBlock):
        return f"```{block.language or ''}\n{block.text}\n```"
    if isinstance(block, TableBlock):
        expanded = _expand_table_grid(block)
        table_md = _render_markdown_table(expanded.grid)
        prefix = [
            p
            for p in (
                f"### {block.sheet_name}" if block.sheet_name else "",
                f"**{block.caption}**" if block.caption else "",
            )
            if p
        ]
        return "\n\n".join(p for p in (*prefix, table_md) if p)
    if isinstance(block, SectionBlock):
        inner = [
            rendered
            for child in block.blocks
            if (rendered := _serialize_raw_baseline_block(child))
        ]
        if block.title:
            inner.insert(0, f"## {block.title}")
        return "\n\n".join(inner)
    return ""


def _compute_baseline_tokens(ir: DocIR) -> int:
    baseline_parts = [
        rendered
        for block in ir.blocks
        if (rendered := _serialize_raw_baseline_block(block))
    ]
    baseline_text = "\n\n".join(baseline_parts)
    structured_baseline_tokens = estimate_tokens(baseline_text)
    raw_tokens = estimate_tokens(ir.raw_text) if ir.raw_text else 0
    return max(structured_baseline_tokens, raw_tokens)


def serialize_doc_ir(
    ir: DocIR,
    opts: ConvertOptions | None = None,
) -> dict[str, str | int | float]:
    """Serialize a DocIR tree into optimized Markdown / TSV / TOON output."""
    options = opts or DEFAULT_CONVERT_OPTIONS
    sections: list[str] = []

    if options.include_meta:
        frontmatter = _format_yaml_frontmatter(ir.meta)
        if frontmatter:
            sections.append(frontmatter)

    for block in ir.blocks:
        rendered = _serialize_block(block, options)
        if rendered:
            sections.append(rendered)

    markdown = "\n\n".join(sections)
    before_tokens = _compute_baseline_tokens(ir)
    after_tokens = estimate_tokens(markdown)

    if before_tokens <= 0:
        reduction_pct = 0.0
    else:
        raw_pct = ((before_tokens - after_tokens) / before_tokens) * 1000.0
        rounded = math.floor(raw_pct + 0.5) / 10.0 if raw_pct >= 0 else 0.0
        reduction_pct = max(0.0, min(100.0, rounded))

    return {
        "markdown": markdown,
        "before_tokens": before_tokens,
        "after_tokens": after_tokens,
        "reduction_pct": reduction_pct,
    }
