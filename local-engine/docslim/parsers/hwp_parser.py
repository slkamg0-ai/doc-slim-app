"""HWPX (ZIP+XML) and HWP 5.0 (external converter + pure-Python OLE2/CFB fallback) parser."""

from __future__ import annotations

import io
import os
import re
import struct
import subprocess
import tempfile
import xml.etree.ElementTree as ET
import zipfile
import zlib
from pathlib import Path

from ..ir import ConvertOptions, DocBlock, DocIR, ParagraphBlock, TableBlock, TableCell
from . import ParseResult

HWP_TO_HWPX_EXE = Path(r"c:\Users\slkam\Documents\HwpToHwpxApp\engine\hwp-to-hwpx.exe")
_CREATE_NO_WINDOW = getattr(subprocess, "CREATE_NO_WINDOW", 0)

_OLE2_MAGIC = b"\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1"
_ENDOFCHAIN = 0xFFFFFFFE
_FREESECT = 0xFFFFFFFF
_FATSECT = 0xFFFFFFFD
_DIFSECT = 0xFFFFFFFC
_NOSTREAM = 0xFFFFFFFF

_EXTENDED_HWP_CTRL_CHARS = frozenset(
    {0x0001, 0x0002, 0x0003, *range(0x0004, 0x000A), 0x000B, 0x000C, *range(0x000E, 0x0018)}
)


def _local_name(tag: str) -> str:
    return tag.rsplit("}", 1)[-1]


def _natural_section_key(name: str) -> tuple[int, str]:
    match = re.search(r"(\d+)", name)
    return (int(match.group(1)) if match else 0, name)


def _extract_hwpx_paragraph_text(p_elem: ET.Element) -> str:
    """Collect text inside a paragraph element while skipping nested table elements."""
    parts: list[str] = []

    def walk(node: ET.Element) -> None:
        lname = _local_name(node.tag)
        if lname == "tbl":
            return
        if lname == "t" and node.text:
            parts.append(node.text)
        elif lname == "lineBreak":
            parts.append("\n")
        elif lname == "tab":
            parts.append("\t")
        for child in node:
            walk(child)

    walk(p_elem)
    return "".join(parts).strip()


def _parse_hwpx_table(tbl_elem: ET.Element) -> TableBlock | None:
    rows: list[list[TableCell]] = []
    for tr in tbl_elem:
        if _local_name(tr.tag) != "tr":
            continue
        row_cells: list[TableCell] = []
        for tc in tr:
            if _local_name(tc.tag) != "tc":
                continue
            colspan = 1
            rowspan = 1
            cell_paragraphs: list[str] = []
            is_header = tc.attrib.get("header") == "1"

            for child in tc:
                cname = _local_name(child.tag)
                if cname == "cellSpan":
                    try:
                        colspan = max(1, int(child.attrib.get("colSpan", "1")))
                    except ValueError:
                        colspan = 1
                    try:
                        rowspan = max(1, int(child.attrib.get("rowSpan", "1")))
                    except ValueError:
                        rowspan = 1
                elif cname == "subList":
                    for sub_p in child:
                        if _local_name(sub_p.tag) == "p":
                            txt = _extract_hwpx_paragraph_text(sub_p)
                            if txt:
                                cell_paragraphs.append(txt)

            row_cells.append(
                TableCell(
                    text="\n".join(cell_paragraphs),
                    rowspan=rowspan if rowspan > 1 else None,
                    colspan=colspan if colspan > 1 else None,
                    is_header=True if (is_header or len(rows) == 0) else None,
                )
            )
        if row_cells:
            rows.append(row_cells)

    if not rows:
        return None
    return TableBlock(rows=rows, has_header=True)


def parse_hwpx_bytes(filename: str, data: bytes, opts: ConvertOptions) -> ParseResult:
    """Parse an HWPX (OWPML ZIP+XML) document into DocIR."""
    del opts
    blocks: list[DocBlock] = []
    raw_chunks: list[str] = []

    with zipfile.ZipFile(io.BytesIO(data), "r") as zf:
        section_names = sorted(
            [
                n
                for n in zf.namelist()
                if re.fullmatch(r"Contents/section\d+\.xml", n, re.IGNORECASE)
            ],
            key=_natural_section_key,
        )

        for sec_name in section_names:
            root = ET.fromstring(zf.read(sec_name))
            for elem in root:
                lname = _local_name(elem.tag)
                if lname == "p":
                    p_text = _extract_hwpx_paragraph_text(elem)
                    if p_text:
                        blocks.append(ParagraphBlock(text=p_text))
                        raw_chunks.append(p_text)
                    for sub in elem.iter():
                        if _local_name(sub.tag) == "tbl":
                            tbl = _parse_hwpx_table(sub)
                            if tbl:
                                blocks.append(tbl)
                elif lname == "tbl":
                    tbl = _parse_hwpx_table(elem)
                    if tbl:
                        blocks.append(tbl)

        warning: str | None = None
        if not blocks and "Preview/PrvText.txt" in zf.namelist():
            prv = zf.read("Preview/PrvText.txt").decode("utf-8", errors="replace").strip()
            if prv:
                blocks.append(ParagraphBlock(text=prv))
                raw_chunks.append(prv)
                warning = "Extracted preview text only from HWPX"

    if not blocks:
        warning = "No extractable content found in HWPX"

    return ParseResult(
        ir=DocIR(
            blocks=blocks,
            meta={"source": filename},
            raw_text="\n\n".join(raw_chunks) if raw_chunks else None,
        ),
        warning=warning,
    )


class _MiniCFBReader:
    """Minimal pure-Python OLE2 Compound File Binary reader for HWP 5.0 streams."""

    def __init__(self, data: bytes) -> None:
        if len(data) < 512 or data[:8] != _OLE2_MAGIC:
            raise ValueError("Invalid OLE2/HWP file header")
        self._data = data
        self._sector_shift = struct.unpack_from("<H", data, 30)[0]
        self._mini_sector_shift = struct.unpack_from("<H", data, 32)[0]
        if self._sector_shift < 7 or self._sector_shift > 16:
            raise ValueError("Corrupted OLE2 sector shift")
        self._sector_size = 1 << self._sector_shift
        self._mini_sector_size = 1 << self._mini_sector_shift

        num_fat_sectors = struct.unpack_from("<I", data, 44)[0]
        self._first_dir_sector = struct.unpack_from("<I", data, 48)[0]
        self._mini_cutoff = struct.unpack_from("<I", data, 56)[0]
        self._first_minifat_sector = struct.unpack_from("<I", data, 60)[0]
        self._first_difat_sector = struct.unpack_from("<I", data, 68)[0]

        self._fat = self._build_fat(num_fat_sectors)
        self._entries = self._read_directory_entries()
        self._minifat = self._read_minifat()
        self._ministream = self._read_ministream()

    def _sector_offset(self, sector_id: int) -> int:
        return (sector_id + 1) * self._sector_size

    def _read_sector(self, sector_id: int) -> bytes:
        start = self._sector_offset(sector_id)
        end = start + self._sector_size
        if start < 0 or end > len(self._data):
            raise ValueError("OLE2 sector out of bounds")
        return self._data[start:end]

    def _build_fat(self, num_fat_sectors: int) -> list[int]:
        fat_sector_ids: list[int] = []
        for i in range(109):
            sid = struct.unpack_from("<I", self._data, 76 + i * 4)[0]
            if sid < _DIFSECT:
                fat_sector_ids.append(sid)

        difat_sid = self._first_difat_sector
        seen: set[int] = set()
        entries_per_sector = (self._sector_size // 4) - 1
        while difat_sid < _DIFSECT and len(fat_sector_ids) < num_fat_sectors:
            if difat_sid in seen:
                break
            seen.add(difat_sid)
            sec = self._read_sector(difat_sid)
            for i in range(entries_per_sector):
                sid = struct.unpack_from("<I", sec, i * 4)[0]
                if sid < _DIFSECT:
                    fat_sector_ids.append(sid)
            difat_sid = struct.unpack_from("<I", sec, entries_per_sector * 4)[0]

        fat: list[int] = []
        ints_per_sec = self._sector_size // 4
        for sid in fat_sector_ids[:num_fat_sectors]:
            sec = self._read_sector(sid)
            fat.extend(struct.unpack_from(f"<{ints_per_sec}I", sec, 0))
        return fat

    def _read_chain(self, start_sector: int, max_bytes: int | None = None) -> bytes:
        chunks: list[bytes] = []
        sid = start_sector
        seen: set[int] = set()
        total = 0
        while sid < _DIFSECT:
            if sid in seen or sid >= len(self._fat):
                break
            seen.add(sid)
            sec = self._read_sector(sid)
            chunks.append(sec)
            total += len(sec)
            if max_bytes is not None and total >= max_bytes:
                break
            sid = self._fat[sid]
        raw = b"".join(chunks)
        return raw[:max_bytes] if max_bytes is not None else raw

    def _read_directory_entries(self) -> list[dict]:
        dir_bytes = self._read_chain(self._first_dir_sector)
        entries: list[dict] = []
        for off in range(0, len(dir_bytes) - 127, 128):
            name_len = struct.unpack_from("<H", dir_bytes, off + 64)[0]
            obj_type = dir_bytes[off + 66]
            left_id, right_id, child_id = struct.unpack_from("<III", dir_bytes, off + 68)
            start_sector = struct.unpack_from("<I", dir_bytes, off + 116)[0]
            size = struct.unpack_from("<Q", dir_bytes, off + 120)[0] & 0xFFFFFFFF
            name = ""
            if 2 <= name_len <= 64:
                name = dir_bytes[off : off + name_len - 2].decode("utf-16le", errors="replace")
            entries.append(
                {
                    "name": name,
                    "type": obj_type,
                    "left": left_id,
                    "right": right_id,
                    "child": child_id,
                    "start_sector": start_sector,
                    "size": size,
                }
            )
        return entries

    def _read_minifat(self) -> list[int]:
        if self._first_minifat_sector >= _DIFSECT:
            return []
        raw = self._read_chain(self._first_minifat_sector)
        count = len(raw) // 4
        return list(struct.unpack_from(f"<{count}I", raw, 0))

    def _read_ministream(self) -> bytes:
        if not self._entries:
            return b""
        root = self._entries[0]
        if root["start_sector"] >= _DIFSECT or root["size"] == 0:
            return b""
        return self._read_chain(root["start_sector"], root["size"])

    def _read_mini_chain(self, start_sector: int, size: int) -> bytes:
        chunks: list[bytes] = []
        sid = start_sector
        seen: set[int] = set()
        while sid < _DIFSECT and sum(len(c) for c in chunks) < size:
            if sid in seen or sid >= len(self._minifat):
                break
            seen.add(sid)
            start = sid * self._mini_sector_size
            end = start + self._mini_sector_size
            chunks.append(self._ministream[start:end])
            sid = self._minifat[sid]
        return b"".join(chunks)[:size]

    def list_streams(self) -> dict[str, int]:
        """Return mapping of normalized stream path -> directory entry index."""
        streams: dict[str, int] = {}
        if not self._entries:
            return streams

        def walk_tree(node_id: int, prefix: str) -> None:
            stack = [node_id]
            visited: set[int] = set()
            while stack:
                idx = stack.pop()
                if idx == _NOSTREAM or idx in visited or idx >= len(self._entries):
                    continue
                visited.add(idx)
                ent = self._entries[idx]
                path = f"{prefix}/{ent['name']}" if prefix else ent["name"]
                if ent["type"] == 2:  # Stream
                    streams[path] = idx
                elif ent["type"] == 1 and ent["child"] != _NOSTREAM:  # Storage
                    walk_tree(ent["child"], path)
                if ent["left"] != _NOSTREAM:
                    stack.append(ent["left"])
                if ent["right"] != _NOSTREAM:
                    stack.append(ent["right"])

        root_child = self._entries[0]["child"]
        if root_child != _NOSTREAM:
            walk_tree(root_child, "")
        return streams

    def read_stream(self, entry_idx: int) -> bytes:
        ent = self._entries[entry_idx]
        size = ent["size"]
        if size == 0:
            return b""
        if size < self._mini_cutoff:
            return self._read_mini_chain(ent["start_sector"], size)
        return self._read_chain(ent["start_sector"], size)


def _decode_hwp_para_text(payload: bytes) -> str:
    chars: list[str] = []
    i = 0
    total = len(payload)
    while i + 1 < total:
        code = struct.unpack_from("<H", payload, i)[0]
        if code == 0x0009:
            chars.append("\t")
            i += 16
            continue
        if code in _EXTENDED_HWP_CTRL_CHARS:
            i += 16
            continue
        if code in (0x000A, 0x000D):
            chars.append("\n")
            i += 2
            continue
        if code < 0x0020:
            i += 2
            continue
        chars.append(chr(code))
        i += 2
    return "".join(chars).strip()


def _extract_hwp5_section_paragraphs(section_bytes: bytes) -> list[str]:
    paragraphs: list[str] = []
    pos = 0
    total = len(section_bytes)
    while pos + 4 <= total:
        header = struct.unpack_from("<I", section_bytes, pos)[0]
        pos += 4
        tag_id = header & 0x3FF
        size = (header >> 20) & 0xFFF
        if size == 0xFFF:
            if pos + 4 > total:
                break
            size = struct.unpack_from("<I", section_bytes, pos)[0]
            pos += 4
        if pos + size > total:
            break
        payload = section_bytes[pos : pos + size]
        pos += size
        if tag_id == 67:  # HWPTAG_PARA_TEXT
            text = _decode_hwp_para_text(payload)
            if text:
                paragraphs.append(text)
    return paragraphs


def convert_hwp_to_hwpx_bytes(filename: str, data: bytes) -> bytes | None:
    """Convert legacy .hwp bytes to .hwpx bytes using local hwp-to-hwpx.exe in a temp dir."""
    if not HWP_TO_HWPX_EXE.is_file():
        return None
    try:
        with tempfile.TemporaryDirectory() as tmp_dir:
            tmp_path = Path(tmp_dir)
            in_dir = tmp_path / "in"
            out_dir = tmp_path / "out"
            in_dir.mkdir(parents=True, exist_ok=True)
            out_dir.mkdir(parents=True, exist_ok=True)
            safe_name = Path(filename).name
            if not safe_name.lower().endswith(".hwp"):
                safe_name = "input.hwp"
            in_path = in_dir / safe_name
            in_path.write_bytes(data)
            proc = subprocess.run(
                [
                    str(HWP_TO_HWPX_EXE),
                    str(in_dir),
                    "--output",
                    str(out_dir),
                    "--timeout-seconds",
                    "45",
                ],
                capture_output=True,
                timeout=60,
                creationflags=_CREATE_NO_WINDOW,
            )
            if proc.returncode == 0:
                candidates = sorted(out_dir.rglob("*.hwpx"))
                if candidates:
                    return candidates[0].read_bytes()
    except Exception:
        return None
    return None


def _try_external_hwp_to_hwpx(filename: str, data: bytes, opts: ConvertOptions) -> ParseResult | None:
    hwpx_bytes = convert_hwp_to_hwpx_bytes(filename, data)
    if hwpx_bytes is not None:
        return parse_hwpx_bytes(filename, hwpx_bytes, opts)
    return None


def parse_hwp_bytes(filename: str, data: bytes, opts: ConvertOptions) -> ParseResult:
    """Parse HWP 5.0 via external converter if available, else pure-Python OLE2/CFB."""
    ext_result = _try_external_hwp_to_hwpx(filename, data, opts)
    if ext_result is not None:
        return ext_result

    reader = _MiniCFBReader(data)
    streams = reader.list_streams()

    is_compressed = False
    if "FileHeader" in streams:
        fh = reader.read_stream(streams["FileHeader"])
        if len(fh) >= 40:
            flags = struct.unpack_from("<I", fh, 36)[0]
            is_compressed = bool(flags & 0x01)
            is_encrypted = bool(flags & 0x02)
            if is_encrypted:
                raise ValueError("HWP file is password-protected")

    section_streams = sorted(
        [path for path in streams if re.fullmatch(r"BodyText/Section\d+", path)],
        key=_natural_section_key,
    )

    blocks: list[DocBlock] = []
    raw_chunks: list[str] = []
    for sec_path in section_streams:
        raw_sec = reader.read_stream(streams[sec_path])
        if is_compressed:
            try:
                raw_sec = zlib.decompress(raw_sec, -15)
            except zlib.error:
                raw_sec = zlib.decompress(raw_sec)
        for para in _extract_hwp5_section_paragraphs(raw_sec):
            blocks.append(ParagraphBlock(text=para))
            raw_chunks.append(para)

    warning: str | None = None
    if not blocks and "PrvText" in streams:
        prv = reader.read_stream(streams["PrvText"]).decode("utf-16le", errors="replace").strip()
        if prv:
            blocks.append(ParagraphBlock(text=prv))
            raw_chunks.append(prv)
            warning = "Extracted preview text via PrvText fallback"

    if not blocks:
        warning = "No extractable text found in HWP"

    return ParseResult(
        ir=DocIR(
            blocks=blocks,
            meta={"source": filename},
            raw_text="\n\n".join(raw_chunks) if raw_chunks else None,
        ),
        warning=warning,
    )
