"""Tests for local-engine document parsers and converter (Task 6)."""

from __future__ import annotations

import io
import sys
import zipfile
from pathlib import Path
from unittest.mock import patch

import fitz
import openpyxl
import pytest
from docx import Document
from docx.oxml import OxmlElement
from docx.oxml.ns import qn
from PIL import Image, ImageDraw
from pptx import Presentation

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from docslim.converter import convert_bytes, convert_file_path, is_ignored_relpath
from docslim.ir import ConvertOptions


def _make_text_image_png(text: str) -> bytes:
    img = Image.new("RGB", (600, 160), color=(255, 255, 255))
    draw = ImageDraw.Draw(img)
    draw.text((24, 56), text, fill=(0, 0, 0))
    buf = io.BytesIO()
    img.save(buf, format="PNG")
    return buf.getvalue()


def test_hybrid_pdf_runs_ocr_only_on_scanned_page() -> None:
    doc = fitz.open()
    page1 = doc.new_page(width=595, height=842)
    page1.insert_text((72, 100), "Project Overview\nThis page has a real text layer.")

    page2 = doc.new_page(width=595, height=842)
    img_bytes = _make_text_image_png("SCAN_TEST_123")
    page2.insert_image(fitz.Rect(50, 100, 545, 260), stream=img_bytes)

    pdf_bytes = doc.tobytes()
    doc.close()

    with patch("docslim.parsers.pdf_parser.ocr_image_bytes", return_value="SCAN_TEST_123") as mock_ocr:
        result = convert_bytes("hybrid.pdf", pdf_bytes, ConvertOptions())

    assert result["status"] == "ok"
    assert result["ocr_pages"] == 1
    assert mock_ocr.call_count == 1
    assert "Project Overview" in result["markdown"]
    assert "SCAN_TEST_123" in result["markdown"]


def test_docx_xlsx_pptx_conversion() -> None:
    # 1. DOCX with <w:ins>, <w:del>, and a 2x2 table
    docx_doc = Document()
    docx_doc.add_heading("Quarterly Report", level=1)
    p = docx_doc.add_paragraph("Status: ")

    ins = OxmlElement("w:ins")
    ins_r = OxmlElement("w:r")
    ins_t = OxmlElement("w:t")
    ins_t.text = "Approved"
    ins_r.append(ins_t)
    ins.append(ins_r)
    p._p.append(ins)

    dele = OxmlElement("w:del")
    del_r = OxmlElement("w:r")
    del_t = OxmlElement("w:delText")
    del_t.text = "Rejected"
    del_r.append(del_t)
    dele.append(del_r)
    p._p.append(dele)

    tbl = docx_doc.add_table(rows=2, cols=2)
    tbl.cell(0, 0).text = "Item"
    tbl.cell(0, 1).text = "Count"
    tbl.cell(1, 0).text = "Widgets"
    tbl.cell(1, 1).text = "42"

    docx_buf = io.BytesIO()
    docx_doc.save(docx_buf)
    docx_res = convert_bytes("report.docx", docx_buf.getvalue(), ConvertOptions(table_format="tsv"))
    assert docx_res["status"] == "ok"
    assert "# Quarterly Report" in docx_res["markdown"]
    assert "Approved" in docx_res["markdown"]
    assert "Rejected" not in docx_res["markdown"]
    assert "Item\tCount" in docx_res["markdown"]
    assert "Widgets\t42" in docx_res["markdown"]

    # 2. XLSX with visible + hidden sheet
    wb = openpyxl.Workbook()
    ws_vis = wb.active
    ws_vis.title = "Summary"
    ws_vis.append(["Metric", "Value"])
    ws_vis.append(["Revenue", 100])

    ws_hid = wb.create_sheet("Secret")
    ws_hid.sheet_state = "hidden"
    ws_hid.append(["Key", "Val"])
    ws_hid.append(["Token", "XYZ"])

    xlsx_buf = io.BytesIO()
    wb.save(xlsx_buf)
    xlsx_bytes = xlsx_buf.getvalue()

    res_no_hidden = convert_bytes("data.xlsx", xlsx_bytes, ConvertOptions(include_hidden_sheets=False))
    assert res_no_hidden["status"] == "ok"
    assert "Summary" in res_no_hidden["markdown"]
    assert "Revenue" in res_no_hidden["markdown"]
    assert "Secret" not in res_no_hidden["markdown"]
    assert "Token" not in res_no_hidden["markdown"]

    res_with_hidden = convert_bytes("data.xlsx", xlsx_bytes, ConvertOptions(include_hidden_sheets=True))
    assert res_with_hidden["status"] == "ok"
    assert "Secret" in res_with_hidden["markdown"]
    assert "Token" in res_with_hidden["markdown"]

    # 3. PPTX with speaker notes
    prs = Presentation()
    slide = prs.slides.add_slide(prs.slide_layouts[1])
    slide.shapes.title.text = "Architecture"
    slide.placeholders[1].text = "Local-first design"
    slide.notes_slide.notes_text_frame.text = "Mention zero-cloud privacy."

    pptx_buf = io.BytesIO()
    prs.save(pptx_buf)
    pptx_bytes = pptx_buf.getvalue()

    res_with_notes = convert_bytes("deck.pptx", pptx_bytes, ConvertOptions(include_speaker_notes=True))
    assert res_with_notes["status"] == "ok"
    assert "Architecture" in res_with_notes["markdown"]
    assert "Local-first design" in res_with_notes["markdown"]
    assert "Mention zero-cloud privacy." in res_with_notes["markdown"]

    res_no_notes = convert_bytes("deck.pptx", pptx_bytes, ConvertOptions(include_speaker_notes=False))
    assert res_no_notes["status"] == "ok"
    assert "Mention zero-cloud privacy." not in res_no_notes["markdown"]


def test_hwp_hwpx_conversion_and_corrupt_hwp_graceful_error() -> None:
    # Minimal valid HWPX with paragraph and merged table
    section_xml = """<?xml version="1.0" encoding="UTF-8"?>
<hs:sec xmlns:hs="http://www.hancom.co.kr/hwpml/2011/section"
        xmlns:hp="http://www.hancom.co.kr/hwpml/2011/paragraph">
  <hp:p>
    <hp:run><hp:t>HWPX Title Paragraph</hp:t></hp:run>
  </hp:p>
  <hp:p>
    <hp:run>
      <hp:tbl>
        <hp:tr>
          <hp:tc>
            <hp:cellSpan colSpan="2" rowSpan="1"/>
            <hp:subList><hp:p><hp:run><hp:t>Merged Header</hp:t></hp:run></hp:p></hp:subList>
          </hp:tc>
        </hp:tr>
        <hp:tr>
          <hp:tc>
            <hp:cellSpan colSpan="1" rowSpan="1"/>
            <hp:subList><hp:p><hp:run><hp:t>Col A</hp:t></hp:run></hp:p></hp:subList>
          </hp:tc>
          <hp:tc>
            <hp:cellSpan colSpan="1" rowSpan="1"/>
            <hp:subList><hp:p><hp:run><hp:t>Col B</hp:t></hp:run></hp:p></hp:subList>
          </hp:tc>
        </hp:tr>
      </hp:tbl>
    </hp:run>
  </hp:p>
</hs:sec>
"""
    hwpx_buf = io.BytesIO()
    with zipfile.ZipFile(hwpx_buf, "w") as zf:
        zf.writestr("Contents/section0.xml", section_xml)

    hwpx_res = convert_bytes("sample.hwpx", hwpx_buf.getvalue(), ConvertOptions(table_format="tsv"))
    assert hwpx_res["status"] == "ok"
    assert "HWPX Title Paragraph" in hwpx_res["markdown"]
    assert "Merged Header\t" in hwpx_res["markdown"]
    assert "Col A\tCol B" in hwpx_res["markdown"]

    # Corrupted .hwp bytes must return status == "error" gracefully
    corrupt_res = convert_bytes("broken.hwp", b"NOT_AN_OLE2_HWP_FILE", ConvertOptions())
    assert corrupt_res["status"] == "error"
    assert corrupt_res["status_note"]
    assert corrupt_res["filename"] == "broken.hwp"


def test_all_text_formats_and_ignored_paths(tmp_path: Path) -> None:
    csv_res = convert_bytes("items.csv", b"name,qty\napple,3\nbanana,5\n", ConvertOptions(table_format="tsv"))
    assert csv_res["status"] == "ok"
    assert "name\tqty" in csv_res["markdown"]
    assert "apple\t3" in csv_res["markdown"]

    json_res = convert_bytes("users.json", b'[{"id": 1, "name": "Kim"}, {"id": 2, "name": "Lee"}]', ConvertOptions(table_format="tsv"))
    assert json_res["status"] == "ok"
    assert "id\tname" in json_res["markdown"]
    assert "1\tKim" in json_res["markdown"]

    html_res = convert_bytes(
        "page.html",
        b"<html><head><script>alert(1)</script></head><body><h1>Hello</h1><p>World</p></body></html>",
        ConvertOptions(),
    )
    assert html_res["status"] == "ok"
    assert "# Hello" in html_res["markdown"]
    assert "World" in html_res["markdown"]
    assert "alert" not in html_res["markdown"]

    eml_bytes = (
        b"From: alice@example.com\r\n"
        b"To: bob@example.com\r\n"
        b"Subject: Weekly Sync\r\n"
        b"Content-Type: text/plain; charset=utf-8\r\n"
        b"\r\n"
        b"Please review the attached notes.\r\n"
    )
    eml_res = convert_bytes("mail.eml", eml_bytes, ConvertOptions())
    assert eml_res["status"] == "ok"
    assert "Weekly Sync" in eml_res["markdown"]
    assert "Please review the attached notes." in eml_res["markdown"]

    # convert_file_path on a real temp file
    txt_file = tmp_path / "note.txt"
    txt_file.write_text("Read-only source test", encoding="utf-8")
    path_res = convert_file_path(txt_file, "sub/note.txt", ConvertOptions())
    assert path_res["status"] == "ok"
    assert path_res["relative_path"] == "sub/note.txt"
    assert "Read-only source test" in path_res["markdown"]

    # Ignored paths
    assert is_ignored_relpath("~$tmp.hwp") is True
    assert is_ignored_relpath("docs/~$draft.docx") is True
    assert is_ignored_relpath(".git/HEAD") is True
    assert is_ignored_relpath("project/node_modules/pkg/index.js") is True
    assert is_ignored_relpath("docs/report.pdf") is False


def test_rtf_epub_ods_and_standalone_image() -> None:
    rtf_bytes = br"{\rtf1\ansi{\fonttbl{\f0 Arial;}}Hello \b RTF\b0\par Second line}"
    rtf_res = convert_bytes("sample.rtf", rtf_bytes, ConvertOptions())
    assert rtf_res["status"] == "ok"
    assert "Hello RTF" in rtf_res["markdown"]
    assert "Second line" in rtf_res["markdown"]

    ods_content_xml = """<?xml version="1.0" encoding="UTF-8"?>
<office:document-content
    xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0"
    xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0"
    xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0">
  <office:body>
    <office:spreadsheet>
      <table:table table:name="Sheet1">
        <table:table-row>
          <table:table-cell><text:p>Col1</text:p></table:table-cell>
          <table:table-cell><text:p>Col2</text:p></table:table-cell>
        </table:table-row>
        <table:table-row>
          <table:table-cell><text:p>Val1</text:p></table:table-cell>
          <table:table-cell><text:p>Val2</text:p></table:table-cell>
        </table:table-row>
      </table:table>
    </office:spreadsheet>
  </office:body>
</office:document-content>
"""
    ods_buf = io.BytesIO()
    with zipfile.ZipFile(ods_buf, "w") as zf:
        zf.writestr("content.xml", ods_content_xml)
    ods_res = convert_bytes("book.ods", ods_buf.getvalue(), ConvertOptions(table_format="tsv"))
    assert ods_res["status"] == "ok"
    assert "Col1\tCol2" in ods_res["markdown"]
    assert "Val1\tVal2" in ods_res["markdown"]

    epub_buf = io.BytesIO()
    with zipfile.ZipFile(epub_buf, "w") as zf:
        zf.writestr(
            "META-INF/container.xml",
            '<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>',
        )
        zf.writestr(
            "OEBPS/content.opf",
            '<?xml version="1.0"?><package xmlns="http://www.idpf.org/2007/opf"><manifest><item id="ch1" href="ch1.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="ch1"/></spine></package>',
        )
        zf.writestr(
            "OEBPS/ch1.xhtml",
            "<html><body><h1>Chapter 1</h1><p>EPUB body text.</p></body></html>",
        )
    epub_res = convert_bytes("book.epub", epub_buf.getvalue(), ConvertOptions())
    assert epub_res["status"] == "ok"
    assert "# Chapter 1" in epub_res["markdown"]
    assert "EPUB body text." in epub_res["markdown"]

    img_bytes = _make_text_image_png("IMG_OCR_OK")
    with patch("docslim.parsers.pdf_parser.ocr_image_bytes", return_value="IMG_OCR_OK"):
        img_res = convert_bytes("scan.png", img_bytes, ConvertOptions())
    assert img_res["status"] == "ok"
    assert img_res["ocr_pages"] == 1
    assert "IMG_OCR_OK" in img_res["markdown"]


def _build_minimal_ole2(entries: list[dict], stream_payloads: dict[int, bytes]) -> bytes:
    """Construct a minimal valid 512-byte-sector OLE2/CFB file for testing."""
    import struct

    sector_size = 512
    # Layout:
    # Sector 0: FAT
    # Sector 1: Directory (4 entries * 128 bytes = 512 bytes)
    # Sector 2..N: Stream sectors (each stream >= 4096 or we set mini_cutoff = 0)
    fat = [0xFFFFFFFF] * 128
    fat[0] = 0xFFFFFFFD  # FATSECT
    fat[1] = 0xFFFFFFFE  # ENDOFCHAIN (Directory)

    next_sector = 2
    data_sectors: list[bytes] = []
    for idx, ent in enumerate(entries):
        payload = stream_payloads.get(idx)
        if payload is not None and len(payload) > 0:
            ent["start_sector"] = next_sector
            ent["size"] = len(payload)
            num_secs = (len(payload) + sector_size - 1) // sector_size
            for s in range(num_secs):
                chunk = payload[s * sector_size : (s + 1) * sector_size]
                data_sectors.append(chunk.ljust(sector_size, b"\x00"))
                fat[next_sector + s] = (
                    0xFFFFFFFE if s == num_secs - 1 else next_sector + s + 1
                )
            next_sector += num_secs

    # Build 512-byte header
    header = bytearray(sector_size)
    header[0:8] = b"\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1"
    struct.pack_into("<H", header, 24, 0x003E)  # Minor version
    struct.pack_into("<H", header, 26, 0x0003)  # Major version 3
    struct.pack_into("<H", header, 28, 0xFFFE)  # Little-endian
    struct.pack_into("<H", header, 30, 9)       # Sector shift (512)
    struct.pack_into("<H", header, 32, 6)       # Mini sector shift (64)
    struct.pack_into("<I", header, 44, 1)       # Num FAT sectors
    struct.pack_into("<I", header, 48, 1)       # First dir sector
    struct.pack_into("<I", header, 56, 0)       # Mini stream cutoff = 0 (all streams in main FAT)
    struct.pack_into("<I", header, 60, 0xFFFFFFFE)  # No MiniFAT
    struct.pack_into("<I", header, 68, 0xFFFFFFFE)  # No DIFAT
    for i in range(109):
        struct.pack_into("<I", header, 76 + i * 4, 0 if i == 0 else 0xFFFFFFFF)

    fat_bytes = struct.pack("<128I", *fat)

    dir_bytes = bytearray(sector_size)
    for idx, ent in enumerate(entries[:4]):
        off = idx * 128
        name_u16 = ent["name"].encode("utf-16le") + b"\x00\x00"
        dir_bytes[off : off + len(name_u16)] = name_u16
        struct.pack_into("<H", dir_bytes, off + 64, len(name_u16))
        dir_bytes[off + 66] = ent["type"]
        dir_bytes[off + 67] = 1  # Black node
        struct.pack_into(
            "<III",
            dir_bytes,
            off + 68,
            ent.get("left", 0xFFFFFFFF),
            ent.get("right", 0xFFFFFFFF),
            ent.get("child", 0xFFFFFFFF),
        )
        struct.pack_into("<I", dir_bytes, off + 116, ent.get("start_sector", 0xFFFFFFFE))
        struct.pack_into("<Q", dir_bytes, off + 120, ent.get("size", 0))

    return bytes(header) + fat_bytes + bytes(dir_bytes) + b"".join(data_sectors)


def test_hwp5_ole2_cfb_and_prvtext_fallback() -> None:
    import struct
    import zlib

    # 1. Valid HWP 5.0 with FileHeader (compressed=True) + BodyText/Section0
    fh_payload = bytearray(256)
    fh_payload[0:17] = b"HWP Document File"
    struct.pack_into("<I", fh_payload, 36, 0x01)  # compressed flag

    # HWPTAG_PARA_TEXT (tag_id=67) with inline 16-byte controls:
    # "Alpha" + 0x0009 (tab, 16 bytes) + "Beta" + 0x0004 (field end, 16 bytes) + "Gamma"
    tab_ctrl = struct.pack("<H7H", 0x0009, 0xBEEF, 0xCAFE, 0, 0, 0, 0, 0)
    fld_ctrl = struct.pack("<H7H", 0x0004, 0xDEAD, 0xBEEF, 0, 0, 0, 0, 0)
    para_payload = (
        "Alpha".encode("utf-16le")
        + tab_ctrl
        + "Beta".encode("utf-16le")
        + fld_ctrl
        + "Gamma".encode("utf-16le")
    )
    rec_header = 67 | (0 << 10) | (len(para_payload) << 20)
    raw_section = struct.pack("<I", rec_header) + para_payload
    comp = zlib.compressobj(level=6, wbits=-15)
    sec0_payload = comp.compress(raw_section) + comp.flush()

    entries = [
        {"name": "Root Entry", "type": 5, "child": 1},
        {"name": "FileHeader", "type": 2, "right": 2},
        {"name": "BodyText", "type": 1, "child": 3},
        {"name": "Section0", "type": 2},
    ]
    hwp_bytes = _build_minimal_ole2(entries, {1: bytes(fh_payload), 3: sec0_payload})

    with patch("docslim.parsers.hwp_parser._try_external_hwp_to_hwpx", return_value=None):
        res = convert_bytes("doc.hwp", hwp_bytes, ConvertOptions())
    assert res["status"] == "ok"
    assert res["markdown"] == "Alpha\tBetaGamma"

    # 2. PrvText fallback case (no BodyText/Section*)
    prv_entries = [
        {"name": "Root Entry", "type": 5, "child": 1},
        {"name": "PrvText", "type": 2},
    ]
    prv_bytes = _build_minimal_ole2(
        prv_entries, {1: "Preview fallback text".encode("utf-16le")}
    )
    with patch("docslim.parsers.hwp_parser._try_external_hwp_to_hwpx", return_value=None):
        prv_res = convert_bytes("preview_only.hwp", prv_bytes, ConvertOptions())
    assert prv_res["status"] == "warning"
    assert "PrvText" in (prv_res["status_note"] or "")
    assert "Preview fallback text" in prv_res["markdown"]


def test_docx_fully_vmerged_row_preserves_alignment() -> None:
    docx_doc = Document()
    tbl = docx_doc.add_table(rows=3, cols=2)
    tbl.cell(0, 0).text = "H1"
    tbl.cell(0, 1).text = "H2"
    tbl.cell(2, 0).text = "B1"
    tbl.cell(2, 1).text = "B2"

    # Set vMerge="restart" on row 0 and vMerge="continue" on ALL cells of row 1
    for col in range(2):
        tc0_pr = tbl.cell(0, col)._tc.get_or_add_tcPr()
        vm0 = OxmlElement("w:vMerge")
        vm0.set(qn("w:val"), "restart")
        tc0_pr.append(vm0)

        tc1_pr = tbl.cell(1, col)._tc.get_or_add_tcPr()
        vm1 = OxmlElement("w:vMerge")
        vm1.set(qn("w:val"), "continue")
        tc1_pr.append(vm1)

    buf = io.BytesIO()
    docx_doc.save(buf)
    res = convert_bytes("vmerge.docx", buf.getvalue(), ConvertOptions(table_format="tsv", remove_empty_rows=False))
    assert res["status"] == "ok"
    assert res["markdown"] == "```tsv\nH1\tH2\n\t\nB1\tB2\n```"
