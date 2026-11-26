"""Text, structured data, markup, email, RTF, EPUB, ODS, and code parsers."""

from __future__ import annotations

import csv
import email
import email.policy
import io
import json
import posixpath
import re
import xml.etree.ElementTree as ET
import zipfile
from pathlib import Path

from bs4 import BeautifulSoup, Tag

from ..ir import (
    CodeBlock,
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

CODE_EXTENSIONS: dict[str, str] = {
    ".py": "python",
    ".js": "javascript",
    ".jsx": "jsx",
    ".ts": "typescript",
    ".tsx": "tsx",
    ".java": "java",
    ".c": "c",
    ".cpp": "cpp",
    ".h": "c",
    ".hpp": "cpp",
    ".cs": "csharp",
    ".go": "go",
    ".rs": "rust",
    ".rb": "ruby",
    ".php": "php",
    ".sh": "bash",
    ".bash": "bash",
    ".ps1": "powershell",
    ".sql": "sql",
    ".css": "css",
    ".scss": "scss",
    ".ini": "ini",
    ".toml": "toml",
    ".cfg": "ini",
    ".conf": "conf",
    ".yaml": "yaml",
    ".yml": "yaml",
    ".xml": "xml",
    ".env": "dotenv",
}

PLAIN_TEXT_EXTENSIONS = frozenset({".txt", ".md", ".log"})


def decode_text_bytes(data: bytes) -> str:
    """Decode bytes with UTF-8/CP949/EUC-KR fallback."""
    for enc in ("utf-8-sig", "utf-8", "cp949", "euc-kr"):
        try:
            return data.decode(enc)
        except UnicodeDecodeError:
            continue
    return data.decode("utf-8", errors="replace")


def _parse_csv_tsv(filename: str, data: bytes, delimiter: str) -> ParseResult:
    text = decode_text_bytes(data)
    reader = csv.reader(io.StringIO(text), delimiter=delimiter)
    rows: list[list[TableCell]] = []
    for r_idx, raw_row in enumerate(reader):
        if not raw_row and r_idx > 0:
            continue
        rows.append(
            [TableCell(text=cell, is_header=True if r_idx == 0 else None) for cell in raw_row]
        )

    blocks: list[DocBlock] = [TableBlock(rows=rows, has_header=True)] if rows else []
    return ParseResult(
        ir=DocIR(blocks=blocks, meta={"source": filename}, raw_text=text or None),
        warning=None if blocks else "Empty CSV/TSV file",
    )


def _records_to_table_block(records: list[dict]) -> TableBlock | None:
    if not records:
        return None
    keys: list[str] = []
    seen: set[str] = set()
    for rec in records:
        for k in rec.keys():
            ks = str(k)
            if ks not in seen:
                seen.add(ks)
                keys.append(ks)
    if not keys:
        return None

    rows: list[list[TableCell]] = [[TableCell(text=k, is_header=True) for k in keys]]
    for rec in records:
        row_cells: list[TableCell] = []
        for k in keys:
            val = rec.get(k, "")
            if isinstance(val, (dict, list)):
                cell_text = json.dumps(val, ensure_ascii=False)
            elif val is None:
                cell_text = ""
            else:
                cell_text = str(val)
            row_cells.append(TableCell(text=cell_text))
        rows.append(row_cells)
    return TableBlock(rows=rows, has_header=True)


def _parse_json(filename: str, data: bytes, is_jsonl: bool) -> ParseResult:
    text = decode_text_bytes(data).strip()
    if not text:
        return ParseResult(
            ir=DocIR(blocks=[], meta={"source": filename}),
            warning="Empty JSON file",
        )

    if is_jsonl:
        items = [json.loads(line) for line in text.splitlines() if line.strip()]
    else:
        items = json.loads(text)

    blocks: list[DocBlock] = []
    if isinstance(items, list) and items and all(isinstance(x, dict) for x in items):
        tbl = _records_to_table_block(items)
        if tbl:
            blocks.append(tbl)
    else:
        compact = json.dumps(items, ensure_ascii=False, separators=(",", ":"))
        blocks.append(CodeBlock(text=compact, language="jsonl" if is_jsonl else "json"))

    return ParseResult(
        ir=DocIR(blocks=blocks, meta={"source": filename}, raw_text=text),
    )


def _html_to_blocks(html_text: str) -> list[DocBlock]:
    soup = BeautifulSoup(html_text, "html.parser")
    for junk in soup(["script", "style", "noscript", "svg", "template"]):
        junk.decompose()

    root = soup.body if soup.body else soup
    blocks: list[DocBlock] = []
    seen_elements: set[int] = set()

    def parse_html_table(tbl: Tag) -> TableBlock | None:
        rows: list[list[TableCell]] = []
        for tr in tbl.find_all("tr"):
            if tr.find_parent("table") is not tbl:
                continue
            row_cells: list[TableCell] = []
            for cell in tr.find_all(["th", "td"], recursive=False):
                txt = cell.get_text(" ", strip=True)
                try:
                    cs = max(1, int(cell.get("colspan", 1)))
                except (TypeError, ValueError):
                    cs = 1
                try:
                    rs = max(1, int(cell.get("rowspan", 1)))
                except (TypeError, ValueError):
                    rs = 1
                row_cells.append(
                    TableCell(
                        text=txt,
                        rowspan=rs if rs > 1 else None,
                        colspan=cs if cs > 1 else None,
                        is_header=True if cell.name == "th" else None,
                    )
                )
            if row_cells:
                rows.append(row_cells)
        return TableBlock(rows=rows, has_header=True) if rows else None

    for tag in root.find_all(["h1", "h2", "h3", "h4", "h5", "h6", "p", "ul", "ol", "pre", "table"]):
        if any(id(parent) in seen_elements for parent in tag.parents):
            continue
        seen_elements.add(id(tag))

        name = tag.name.lower()
        if name in ("h1", "h2", "h3", "h4", "h5", "h6"):
            txt = tag.get_text(" ", strip=True)
            if txt:
                blocks.append(HeadingBlock(level=int(name[1]), text=txt))  # type: ignore[arg-type]
        elif name == "p":
            txt = tag.get_text(" ", strip=True)
            if txt:
                blocks.append(ParagraphBlock(text=txt))
        elif name in ("ul", "ol"):
            items = [li.get_text(" ", strip=True) for li in tag.find_all("li", recursive=False)]
            items = [x for x in items if x]
            if items:
                blocks.append(ListBlock(items=items, ordered=(name == "ol")))
        elif name == "pre":
            code_txt = tag.get_text("\n")
            if code_txt.strip():
                blocks.append(CodeBlock(text=code_txt.strip()))
        elif name == "table":
            tbl = parse_html_table(tag)
            if tbl:
                blocks.append(tbl)

    if not blocks:
        fallback = root.get_text("\n", strip=True)
        if fallback:
            blocks.append(ParagraphBlock(text=fallback))
    return blocks


def _parse_html(filename: str, data: bytes) -> ParseResult:
    text = decode_text_bytes(data)
    blocks = _html_to_blocks(text)
    return ParseResult(
        ir=DocIR(blocks=blocks, meta={"source": filename}, raw_text=text or None),
        warning=None if blocks else "No extractable content found in HTML",
    )


def _parse_eml(filename: str, data: bytes) -> ParseResult:
    msg = email.parser.BytesParser(policy=email.policy.default).parsebytes(data)
    blocks: list[DocBlock] = []
    raw_chunks: list[str] = []

    header_lines: list[str] = []
    for hdr in ("Subject", "From", "To", "Cc", "Date"):
        val = msg.get(hdr)
        if val:
            header_lines.append(f"{hdr}: {val}")
    if header_lines:
        hdr_text = "\n".join(header_lines)
        blocks.append(ParagraphBlock(text=hdr_text))
        raw_chunks.append(hdr_text)

    plain_parts: list[str] = []
    html_parts: list[str] = []
    attachments: list[str] = []

    if msg.is_multipart():
        for part in msg.walk():
            if part.is_multipart():
                continue
            disp = (part.get_content_disposition() or "").lower()
            att_name = part.get_filename()
            if disp == "attachment" or att_name:
                if att_name:
                    attachments.append(att_name)
                if disp == "attachment":
                    continue
            ctype = part.get_content_type()
            payload = part.get_payload(decode=True) or b""
            charset = part.get_content_charset() or "utf-8"
            try:
                decoded = payload.decode(charset, errors="replace")
            except LookupError:
                decoded = decode_text_bytes(payload)
            if ctype == "text/plain":
                plain_parts.append(decoded)
            elif ctype == "text/html":
                html_parts.append(decoded)
    else:
        payload = msg.get_payload(decode=True) or b""
        charset = msg.get_content_charset() or "utf-8"
        try:
            decoded = payload.decode(charset, errors="replace")
        except LookupError:
            decoded = decode_text_bytes(payload)
        if msg.get_content_type() == "text/html":
            html_parts.append(decoded)
        else:
            plain_parts.append(decoded)

    if plain_parts:
        body = "\n\n".join(p.strip() for p in plain_parts if p.strip())
        if body:
            blocks.append(ParagraphBlock(text=body))
            raw_chunks.append(body)
    elif html_parts:
        for html_chunk in html_parts:
            blocks.extend(_html_to_blocks(html_chunk))
            raw_chunks.append(html_chunk)

    if attachments:
        att_line = f"Attachments: {', '.join(attachments)}"
        blocks.append(ParagraphBlock(text=att_line))
        raw_chunks.append(att_line)

    return ParseResult(
        ir=DocIR(
            blocks=blocks,
            meta={"source": filename, "subject": msg.get("Subject")},
            raw_text="\n\n".join(raw_chunks) if raw_chunks else None,
        ),
        warning=None if blocks else "Empty EML message",
    )


_RTF_SKIP_DESTINATIONS = frozenset(
    {
        "fonttbl",
        "colortbl",
        "stylesheet",
        "info",
        "pict",
        "object",
        "header",
        "footer",
        "headerl",
        "headerr",
        "headerf",
        "footerl",
        "footerr",
        "footerf",
        "fldinst",
        "xmlnstbl",
    }
)


def _strip_rtf(rtf_text: str) -> str:
    """Pure-Python RTF text extractor handling control words, hex escapes, and \\uN."""
    stack: list[tuple[int, bool]] = []
    uc_skip = 1
    skip_group = False
    out: list[str] = []
    i = 0
    n = len(rtf_text)

    while i < n:
        ch = rtf_text[i]
        if ch == "{":
            stack.append((uc_skip, skip_group))
            i += 1
        elif ch == "}":
            if stack:
                uc_skip, skip_group = stack.pop()
            i += 1
        elif ch == "\\":
            i += 1
            if i >= n:
                break
            nxt = rtf_text[i]
            if nxt in ("\\", "{", "}"):
                if not skip_group:
                    out.append(nxt)
                i += 1
            elif nxt == "'":
                hex_str = rtf_text[i + 1 : i + 3]
                i += 3
                if not skip_group and len(hex_str) == 2:
                    try:
                        out.append(bytes([int(hex_str, 16)]).decode("cp1252", errors="replace"))
                    except ValueError:
                        pass
            elif nxt in ("\r", "\n"):
                if not skip_group:
                    out.append("\n")
                i += 1
            elif nxt == "*":
                skip_group = True
                i += 1
            elif nxt.isalpha():
                m = re.match(r"([a-zA-Z]+)(-?\d+)? ?", rtf_text[i:])
                if m:
                    word = m.group(1)
                    arg = m.group(2)
                    i += len(m.group(0))
                    if word in _RTF_SKIP_DESTINATIONS:
                        skip_group = True
                    elif word == "uc" and arg is not None:
                        uc_skip = max(0, int(arg))
                    elif word == "u" and arg is not None:
                        codepoint = int(arg)
                        if codepoint < 0:
                            codepoint += 65536
                        if not skip_group:
                            out.append(chr(codepoint))
                        # Skip replacement ANSI chars
                        skipped = 0
                        while skipped < uc_skip and i < n and rtf_text[i] not in ("{", "}", "\\"):
                            i += 1
                            skipped += 1
                    elif not skip_group:
                        if word in ("par", "line"):
                            out.append("\n")
                        elif word == "tab":
                            out.append("\t")
                else:
                    i += 1
            else:
                i += 1
        elif ch in ("\r", "\n"):
            i += 1
        else:
            if not skip_group:
                out.append(ch)
            i += 1

    return re.sub(r"\n{3,}", "\n\n", "".join(out)).strip()


def _parse_rtf(filename: str, data: bytes) -> ParseResult:
    raw = data.decode("latin-1", errors="replace")
    text = _strip_rtf(raw)
    blocks: list[DocBlock] = [ParagraphBlock(text=text)] if text else []
    return ParseResult(
        ir=DocIR(blocks=blocks, meta={"source": filename}, raw_text=text or None),
        warning=None if blocks else "No extractable text found in RTF",
    )


def _parse_epub(filename: str, data: bytes) -> ParseResult:
    blocks: list[DocBlock] = []
    raw_chunks: list[str] = []

    with zipfile.ZipFile(io.BytesIO(data), "r") as zf:
        opf_path: str | None = None
        if "META-INF/container.xml" in zf.namelist():
            container = ET.fromstring(zf.read("META-INF/container.xml"))
            for elem in container.iter():
                if elem.tag.endswith("rootfile") and elem.attrib.get("full-path"):
                    opf_path = elem.attrib["full-path"]
                    break

        spine_hrefs: list[str] = []
        if opf_path and opf_path in zf.namelist():
            opf_dir = posixpath.dirname(opf_path)
            opf_root = ET.fromstring(zf.read(opf_path))
            manifest: dict[str, str] = {}
            for elem in opf_root.iter():
                if elem.tag.endswith("item") and elem.attrib.get("id") and elem.attrib.get("href"):
                    href = elem.attrib["href"]
                    full_href = posixpath.normpath(posixpath.join(opf_dir, href)) if opf_dir else href
                    manifest[elem.attrib["id"]] = full_href
            for elem in opf_root.iter():
                if elem.tag.endswith("itemref") and elem.attrib.get("idref"):
                    target = manifest.get(elem.attrib["idref"])
                    if target:
                        spine_hrefs.append(target)

        if not spine_hrefs:
            spine_hrefs = sorted(
                n for n in zf.namelist() if n.lower().endswith((".xhtml", ".html", ".htm"))
            )

        for href in spine_hrefs:
            if href not in zf.namelist():
                continue
            html_str = decode_text_bytes(zf.read(href))
            chapter_blocks = _html_to_blocks(html_str)
            if chapter_blocks:
                blocks.append(SectionBlock(blocks=chapter_blocks))
                raw_chunks.append(html_str)

    return ParseResult(
        ir=DocIR(
            blocks=blocks,
            meta={"source": filename},
            raw_text="\n\n".join(raw_chunks) if raw_chunks else None,
        ),
        warning=None if blocks else "No extractable content found in EPUB",
    )


def _parse_ods(filename: str, data: bytes, opts: ConvertOptions) -> ParseResult:
    del opts
    _TABLE_NS = "urn:oasis:names:tc:opendocument:xmlns:table:1.0"
    _TEXT_NS = "urn:oasis:names:tc:opendocument:xmlns:text:1.0"

    blocks: list[DocBlock] = []
    raw_chunks: list[str] = []

    with zipfile.ZipFile(io.BytesIO(data), "r") as zf:
        if "content.xml" not in zf.namelist():
            raise ValueError("Invalid ODS archive: missing content.xml")
        root = ET.fromstring(zf.read("content.xml"))
        for tbl_elem in root.iter(f"{{{_TABLE_NS}}}table"):
            sheet_name = tbl_elem.attrib.get(f"{{{_TABLE_NS}}}name")
            rows: list[list[TableCell]] = []
            for r_idx, tr in enumerate(tbl_elem.findall(f"{{{_TABLE_NS}}}table-row")):
                row_cells: list[TableCell] = []
                for tc in tr:
                    if tc.tag not in (
                        f"{{{_TABLE_NS}}}table-cell",
                        f"{{{_TABLE_NS}}}covered-table-cell",
                    ):
                        continue
                    if tc.tag == f"{{{_TABLE_NS}}}covered-table-cell":
                        continue
                    repeat = int(tc.attrib.get(f"{{{_TABLE_NS}}}number-columns-repeated", "1"))
                    colspan = int(tc.attrib.get(f"{{{_TABLE_NS}}}number-columns-spanned", "1"))
                    rowspan = int(tc.attrib.get(f"{{{_TABLE_NS}}}number-rows-spanned", "1"))
                    p_texts = [
                        "".join(p.itertext()).strip()
                        for p in tc.findall(f"{{{_TEXT_NS}}}p")
                    ]
                    cell_text = "\n".join(t for t in p_texts if t)
                    # Cap trailing empty repeated cells (common in ODS up to 1024 cols)
                    effective_repeat = min(repeat, 64) if cell_text else min(repeat, 16)
                    for _ in range(effective_repeat):
                        row_cells.append(
                            TableCell(
                                text=cell_text,
                                rowspan=rowspan if rowspan > 1 else None,
                                colspan=colspan if colspan > 1 else None,
                                is_header=True if r_idx == 0 else None,
                            )
                        )
                        if cell_text:
                            raw_chunks.append(cell_text)
                if any(c.text for c in row_cells):
                    rows.append(row_cells)

            if rows:
                blocks.append(TableBlock(rows=rows, sheet_name=sheet_name, has_header=True))

    return ParseResult(
        ir=DocIR(
            blocks=blocks,
            meta={"source": filename},
            raw_text="\n".join(raw_chunks) if raw_chunks else None,
        ),
        warning=None if blocks else "No extractable data found in ODS",
    )


def parse_text_bytes(filename: str, data: bytes, opts: ConvertOptions) -> ParseResult:
    """Parse text, tabular data, markup, email, RTF, EPUB, ODS, or code files."""
    ext = Path(filename).suffix.lower()

    if ext == ".csv":
        return _parse_csv_tsv(filename, data, ",")
    if ext == ".tsv":
        return _parse_csv_tsv(filename, data, "\t")
    if ext == ".json":
        return _parse_json(filename, data, is_jsonl=False)
    if ext == ".jsonl":
        return _parse_json(filename, data, is_jsonl=True)
    if ext in (".html", ".htm"):
        return _parse_html(filename, data)
    if ext == ".eml":
        return _parse_eml(filename, data)
    if ext == ".rtf":
        return _parse_rtf(filename, data)
    if ext == ".epub":
        return _parse_epub(filename, data)
    if ext == ".ods":
        return _parse_ods(filename, data, opts)

    text = decode_text_bytes(data).strip()
    if ext in CODE_EXTENSIONS:
        blocks: list[DocBlock] = (
            [CodeBlock(text=text, language=CODE_EXTENSIONS[ext])] if text else []
        )
    else:
        blocks = [ParagraphBlock(text=text)] if text else []

    return ParseResult(
        ir=DocIR(blocks=blocks, meta={"source": filename}, raw_text=text or None),
        warning=None if blocks else "Empty text file",
    )
