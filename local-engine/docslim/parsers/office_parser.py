"""Microsoft Office (DOCX, XLSX/XLSM/XLS, PPTX) parser."""

from __future__ import annotations

import datetime as dt
import io
import re

import docx
import openpyxl
import pptx
import xlrd
from openpyxl.utils import get_column_letter

from ..ir import (
    ConvertOptions,
    DocBlock,
    DocIR,
    HeadingBlock,
    ListBlock,
    ParagraphBlock,
    SectionBlock,
    TableBlock,
    TableCell,
)
from . import ParseResult

_W_NS = "http://schemas.openxmlformats.org/wordprocessingml/2006/main"


def _wtag(local: str) -> str:
    return f"{{{_W_NS}}}{local}"


def _format_excel_value(val: object) -> str:
    if val is None:
        return ""
    if isinstance(val, bool):
        return "TRUE" if val else "FALSE"
    if isinstance(val, float):
        if val.is_integer():
            return str(int(val))
        return str(val)
    if isinstance(val, (dt.datetime, dt.date)):
        return val.isoformat()
    return str(val)


def parse_xlsx_bytes(filename: str, data: bytes, opts: ConvertOptions) -> ParseResult:
    """Parse .xlsx / .xlsm using openpyxl with hidden sheet/row/col & merge handling."""
    wb = openpyxl.load_workbook(io.BytesIO(data), data_only=True, read_only=False)
    try:
        blocks: list[DocBlock] = []
        raw_chunks: list[str] = []

        for ws in wb.worksheets:
            is_hidden_sheet = ws.sheet_state != "visible"
            if is_hidden_sheet and not opts.include_hidden_sheets:
                continue

            max_row = ws.max_row or 0
            max_col = ws.max_column or 0
            if max_row == 0 or max_col == 0:
                continue

            visible_rows: list[int] = []
            for r in range(1, max_row + 1):
                if not opts.include_hidden_sheets and ws.row_dimensions[r].hidden:
                    continue
                visible_rows.append(r)

            visible_cols: list[int] = []
            for c in range(1, max_col + 1):
                col_letter = get_column_letter(c)
                if not opts.include_hidden_sheets and ws.column_dimensions[col_letter].hidden:
                    continue
                visible_cols.append(c)

            if not visible_rows or not visible_cols:
                continue

            visible_row_set = set(visible_rows)
            visible_col_set = set(visible_cols)

            merge_spans: dict[tuple[int, int], tuple[int, int]] = {}
            covered_cells: set[tuple[int, int]] = set()
            for rng in ws.merged_cells.ranges:
                r_span = sum(1 for r in range(rng.min_row, rng.max_row + 1) if r in visible_row_set)
                c_span = sum(1 for c in range(rng.min_col, rng.max_col + 1) if c in visible_col_set)
                if r_span == 0 or c_span == 0:
                    continue
                anchor_r = next(r for r in range(rng.min_row, rng.max_row + 1) if r in visible_row_set)
                anchor_c = next(c for c in range(rng.min_col, rng.max_col + 1) if c in visible_col_set)
                merge_spans[(anchor_r, anchor_c)] = (r_span, c_span)
                for r in range(rng.min_row, rng.max_row + 1):
                    for c in range(rng.min_col, rng.max_col + 1):
                        if (r, c) != (anchor_r, anchor_c):
                            covered_cells.add((r, c))

            rows: list[list[TableCell]] = []
            for r_idx, r in enumerate(visible_rows):
                row_cells: list[TableCell] = []
                for c in visible_cols:
                    if (r, c) in covered_cells:
                        continue
                    text = _format_excel_value(ws.cell(row=r, column=c).value)
                    rs, cs = merge_spans.get((r, c), (1, 1))
                    row_cells.append(
                        TableCell(
                            text=text,
                            rowspan=rs if rs > 1 else None,
                            colspan=cs if cs > 1 else None,
                            is_header=True if r_idx == 0 else None,
                        )
                    )
                    if text:
                        raw_chunks.append(text)
                rows.append(row_cells)

            if rows:
                blocks.append(
                    TableBlock(
                        rows=rows,
                        sheet_name=ws.title,
                        is_hidden=is_hidden_sheet,
                        has_header=True,
                    )
                )

        warning = None if blocks else "No visible data found in workbook"
        return ParseResult(
            ir=DocIR(
                blocks=blocks,
                meta={"source": filename, "sheets": len(wb.worksheets)},
                raw_text="\n".join(raw_chunks) if raw_chunks else None,
            ),
            warning=warning,
        )
    finally:
        wb.close()


def convert_xls_to_xlsx_bytes(data: bytes) -> tuple[bytes, int]:
    """Convert legacy .xls bytes to modern .xlsx bytes preserving sheets, values, and dates."""
    wb_xls = xlrd.open_workbook(file_contents=data)
    wb_xlsx = openpyxl.Workbook()
    # Remove default empty sheet when source has sheets
    if wb_xls.nsheets > 0:
        wb_xlsx.remove(wb_xlsx.active)

    for sheet in wb_xls.sheets():
        ws = wb_xlsx.create_sheet(title=sheet.name[:31] or "Sheet")
        if sheet.visibility != 0:
            ws.sheet_state = "hidden"
        for r in range(sheet.nrows):
            for c in range(sheet.ncols):
                cell = sheet.cell(r, c)
                val = cell.value
                if cell.ctype == xlrd.XL_CELL_DATE:
                    try:
                        val = xlrd.xldate_as_datetime(val, wb_xls.datemode)
                    except Exception:
                        pass
                elif cell.ctype == xlrd.XL_CELL_BOOLEAN:
                    val = bool(val)
                elif cell.ctype == xlrd.XL_CELL_EMPTY:
                    continue
                ws.cell(row=r + 1, column=c + 1, value=val)
        for rlo, rhi, clo, chi in getattr(sheet, "merged_cells", []):
            if rhi > rlo and chi > clo:
                ws.merge_cells(
                    start_row=rlo + 1,
                    start_column=clo + 1,
                    end_row=rhi,
                    end_column=chi,
                )

    buf = io.BytesIO()
    wb_xlsx.save(buf)
    wb_xlsx.close()
    return buf.getvalue(), wb_xls.nsheets


def parse_xls_bytes(filename: str, data: bytes, opts: ConvertOptions) -> ParseResult:
    """Parse legacy .xls using xlrd."""
    wb = xlrd.open_workbook(file_contents=data)
    blocks: list[DocBlock] = []
    raw_chunks: list[str] = []

    for sheet in wb.sheets():
        is_hidden = sheet.visibility != 0
        if is_hidden and not opts.include_hidden_sheets:
            continue
        rows: list[list[TableCell]] = []
        for r in range(sheet.nrows):
            row_cells: list[TableCell] = []
            for c in range(sheet.ncols):
                cell_val = sheet.cell_value(r, c)
                text = _format_excel_value(cell_val)
                row_cells.append(TableCell(text=text, is_header=True if r == 0 else None))
                if text:
                    raw_chunks.append(text)
            rows.append(row_cells)
        if rows:
            blocks.append(
                TableBlock(
                    rows=rows,
                    sheet_name=sheet.name,
                    is_hidden=is_hidden,
                    has_header=True,
                )
            )

    warning = None if blocks else "No visible data found in XLS workbook"
    return ParseResult(
        ir=DocIR(
            blocks=blocks,
            meta={"source": filename, "sheets": wb.nsheets},
            raw_text="\n".join(raw_chunks) if raw_chunks else None,
        ),
        warning=warning,
    )


def _extract_docx_p_text(p_elem) -> str:
    """Extract paragraph text including <w:ins> and excluding <w:del>."""
    parts: list[str] = []

    def walk(node) -> None:
        tag = node.tag
        if tag in (_wtag("del"), _wtag("delText"), _wtag("moveFrom")):
            return
        if tag == _wtag("t") and node.text:
            parts.append(node.text)
        elif tag == _wtag("tab"):
            parts.append("\t")
        elif tag in (_wtag("br"), _wtag("cr")):
            parts.append("\n")
        for child in node:
            walk(child)

    walk(p_elem)
    return "".join(parts).strip()


def _get_docx_p_style(p_elem, doc: docx.document.Document) -> tuple[str, bool]:
    """Return (style_name_lower, has_num_pr)."""
    p_pr = p_elem.find(_wtag("pPr"))
    style_name = ""
    has_num = False
    if p_pr is not None:
        p_style = p_pr.find(_wtag("pStyle"))
        if p_style is not None:
            val = p_style.attrib.get(_wtag("val"), "")
            style_name = val.lower()
            for style_obj in doc.styles:
                if style_obj.style_id == val:
                    style_name = (style_obj.name or val).lower()
                    break
        has_num = p_pr.find(_wtag("numPr")) is not None
    return style_name, has_num


def _parse_docx_table(tbl_elem) -> TableBlock | None:
    raw_rows: list[list[dict]] = []
    for tr in tbl_elem.findall(_wtag("tr")):
        row_info: list[dict] = []
        for tc in tr.findall(_wtag("tc")):
            tc_pr = tc.find(_wtag("tcPr"))
            colspan = 1
            vmerge: str | None = None
            if tc_pr is not None:
                gs = tc_pr.find(_wtag("gridSpan"))
                if gs is not None:
                    try:
                        colspan = max(1, int(gs.attrib.get(_wtag("val"), "1")))
                    except ValueError:
                        colspan = 1
                vm = tc_pr.find(_wtag("vMerge"))
                if vm is not None:
                    vmerge = vm.attrib.get(_wtag("val"), "continue")

            para_texts = [
                t for p in tc.findall(_wtag("p")) if (t := _extract_docx_p_text(p))
            ]
            row_info.append(
                {
                    "text": "\n".join(para_texts),
                    "colspan": colspan,
                    "vmerge": vmerge,
                    "rowspan": 1,
                    "skip": False,
                }
            )
        if row_info:
            raw_rows.append(row_info)

    if not raw_rows:
        return None

    # Resolve vertical merges by grid column index
    active_vmerge: dict[int, dict] = {}
    for row_info in raw_rows:
        col_idx = 0
        for cell in row_info:
            if cell["vmerge"] == "continue" and col_idx in active_vmerge:
                active_vmerge[col_idx]["rowspan"] += 1
                cell["skip"] = True
            elif cell["vmerge"] == "restart":
                active_vmerge[col_idx] = cell
            else:
                active_vmerge.pop(col_idx, None)
            col_idx += cell["colspan"]

    table_rows: list[list[TableCell]] = []
    for r_idx, row_info in enumerate(raw_rows):
        cells: list[TableCell] = []
        for cell in row_info:
            if cell["skip"]:
                continue
            cells.append(
                TableCell(
                    text=cell["text"],
                    rowspan=cell["rowspan"] if cell["rowspan"] > 1 else None,
                    colspan=cell["colspan"] if cell["colspan"] > 1 else None,
                    is_header=True if r_idx == 0 else None,
                )
            )
        # Always append even if all cells were skipped (fully vMerged row) to preserve row indices
        table_rows.append(cells)

    return TableBlock(rows=table_rows, has_header=True) if table_rows else None


def parse_docx_bytes(filename: str, data: bytes, opts: ConvertOptions) -> ParseResult:
    """Parse .docx preserving headings, lists, tracked changes (w:ins/w:del), and merged tables."""
    del opts
    doc = docx.Document(io.BytesIO(data))
    blocks: list[DocBlock] = []
    raw_chunks: list[str] = []
    pending_list: list[str] = []
    pending_ordered = False

    def flush_list() -> None:
        nonlocal pending_list
        if pending_list:
            blocks.append(ListBlock(items=pending_list, ordered=pending_ordered))
            pending_list = []

    for child in doc.element.body:
        if child.tag == _wtag("p"):
            text = _extract_docx_p_text(child)
            if not text:
                continue
            raw_chunks.append(text)
            style_name, has_num = _get_docx_p_style(child, doc)

            if style_name == "title":
                flush_list()
                blocks.append(HeadingBlock(level=1, text=text))
            elif m := re.match(r"heading\s*([1-6])", style_name):
                flush_list()
                lvl = int(m.group(1))
                blocks.append(HeadingBlock(level=lvl, text=text))  # type: ignore[arg-type]
            elif has_num or style_name.startswith("list"):
                is_ordered = "number" in style_name
                if pending_list and is_ordered != pending_ordered:
                    flush_list()
                pending_ordered = is_ordered
                pending_list.append(text)
            else:
                flush_list()
                blocks.append(ParagraphBlock(text=text))

        elif child.tag == _wtag("tbl"):
            flush_list()
            tbl = _parse_docx_table(child)
            if tbl:
                blocks.append(tbl)
                for row in tbl.rows:
                    for cell in row:
                        if cell.text:
                            raw_chunks.append(cell.text)

    flush_list()
    warning = None if blocks else "No extractable content found in DOCX"
    return ParseResult(
        ir=DocIR(
            blocks=blocks,
            meta={"source": filename},
            raw_text="\n\n".join(raw_chunks) if raw_chunks else None,
        ),
        warning=warning,
    )


def parse_pptx_bytes(filename: str, data: bytes, opts: ConvertOptions) -> ParseResult:
    """Parse .pptx slides, tables, and speaker notes."""
    del opts
    prs = pptx.Presentation(io.BytesIO(data))
    blocks: list[DocBlock] = []
    raw_chunks: list[str] = []

    for idx, slide in enumerate(prs.slides, start=1):
        slide_blocks: list[DocBlock] = []
        title_shape = slide.shapes.title
        title_text = title_shape.text.strip() if title_shape and title_shape.has_text_frame else ""
        if title_text:
            raw_chunks.append(title_text)

        for shape in slide.shapes:
            if title_shape is not None and shape == title_shape:
                continue
            if shape.has_table:
                tbl_rows: list[list[TableCell]] = []
                for r_idx, row in enumerate(shape.table.rows):
                    row_cells: list[TableCell] = []
                    for cell in row.cells:
                        txt = cell.text.strip()
                        row_cells.append(TableCell(text=txt, is_header=True if r_idx == 0 else None))
                        if txt:
                            raw_chunks.append(txt)
                    tbl_rows.append(row_cells)
                if tbl_rows:
                    slide_blocks.append(TableBlock(rows=tbl_rows, has_header=True))
            elif shape.has_text_frame:
                lines = [p.text.strip() for p in shape.text_frame.paragraphs if p.text.strip()]
                if lines:
                    body_text = "\n".join(lines)
                    slide_blocks.append(ParagraphBlock(text=body_text))
                    raw_chunks.append(body_text)

        if slide.has_notes_slide and slide.notes_slide.notes_text_frame:
            notes = slide.notes_slide.notes_text_frame.text.strip()
            if notes:
                slide_blocks.append(ParagraphBlock(text=notes, is_speaker_note=True))
                raw_chunks.append(notes)

        if title_text or slide_blocks:
            section_title = f"Slide {idx}: {title_text}" if title_text else f"Slide {idx}"
            blocks.append(SectionBlock(title=section_title, blocks=slide_blocks))

    warning = None if blocks else "No extractable content found in PPTX"
    return ParseResult(
        ir=DocIR(
            blocks=blocks,
            meta={"source": filename, "slides": len(prs.slides)},
            raw_text="\n\n".join(raw_chunks) if raw_chunks else None,
        ),
        warning=warning,
    )
