import math
import sys
from pathlib import Path

import fitz

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from docslim.ir import (
    CodeBlock,
    ConvertOptions,
    DocIR,
    HeadingBlock,
    ListBlock,
    ParagraphBlock,
    SectionBlock,
    TableBlock,
    TableCell,
)
from docslim.ocr import is_winrt_ocr_available, ocr_image_bytes
from docslim.serializer import serialize_doc_ir
from docslim.tokens import estimate_tokens


def test_tsv_merged_cells_parity() -> None:
    ir = DocIR(
        blocks=[
            TableBlock(
                rows=[
                    [
                        TableCell(text="구분", colspan=2, is_header=True),
                        TableCell(text="비고", is_header=True),
                    ],
                    [
                        TableCell(text="토목\n공사\tA", rowspan=2),
                        TableCell(text="착공"),
                        TableCell(text="정상"),
                    ],
                    [
                        TableCell(text="준공"),
                        TableCell(text="예정"),
                    ],
                    [
                        TableCell(text="   "),
                        TableCell(text="\n\t"),
                        TableCell(text=""),
                    ],
                ]
            )
        ]
    )

    result = serialize_doc_ir(ir, ConvertOptions(table_format="tsv"))

    expected_markdown = "\n".join(
        [
            "```tsv",
            "구분\t\t비고",
            "토목 공사 A\t착공\t정상",
            "\t준공\t예정",
            "```",
        ]
    )
    assert result["markdown"] == expected_markdown

    # Exact parity with TypeScript serializer baseline (markdown table of expanded 4x3 grid)
    raw_baseline = "\n".join(
        [
            "| 구분 |  | 비고 |",
            "| --- | --- | --- |",
            "| 토목 공사 A | 착공 | 정상 |",
            "|  | 준공 | 예정 |",
            "|  |  |  |",
        ]
    )
    expected_before = estimate_tokens(raw_baseline)
    expected_after = estimate_tokens(expected_markdown)
    expected_pct = max(
        0.0,
        min(
            100.0,
            round(((expected_before - expected_after) / expected_before) * 1000) / 10,
        ),
    )

    assert result["before_tokens"] == expected_before
    assert result["after_tokens"] == expected_after
    assert result["reduction_pct"] == expected_pct


def test_toon_and_irregular_fallback() -> None:
    uniform_ir = DocIR(
        blocks=[
            TableBlock(
                has_header=True,
                rows=[
                    [
                        TableCell(text="항목", is_header=True),
                        TableCell(text="금액", is_header=True),
                    ],
                    [TableCell(text="인건비"), TableCell(text="1000000")],
                    [TableCell(text="재료비"), TableCell(text="500000")],
                ],
            )
        ]
    )
    uniform_res = serialize_doc_ir(uniform_ir, ConvertOptions(table_format="toon"))
    assert uniform_res["markdown"] == "\n".join(
        [
            "table[2]{항목,금액}:",
            "  인건비,1000000",
            "  재료비,500000",
        ]
    )

    # Headerless table -> fallback to ```tsv
    headerless_ir = DocIR(
        blocks=[
            TableBlock(
                has_header=False,
                rows=[
                    [TableCell(text="A"), TableCell(text="1")],
                    [TableCell(text="B"), TableCell(text="2")],
                ],
            )
        ]
    )
    headerless_res = serialize_doc_ir(headerless_ir, ConvertOptions(table_format="toon"))
    assert "```tsv" in headerless_res["markdown"]
    assert "table[" not in headerless_res["markdown"]

    # Uneven row widths -> fallback to ```tsv
    uneven_ir = DocIR(
        blocks=[
            TableBlock(
                has_header=True,
                rows=[
                    [
                        TableCell(text="항목", is_header=True),
                        TableCell(text="금액", is_header=True),
                        TableCell(text="비고", is_header=True),
                    ],
                    [TableCell(text="인건비"), TableCell(text="1000000")],
                ],
            )
        ]
    )
    uneven_res = serialize_doc_ir(uneven_ir, ConvertOptions(table_format="toon"))
    assert uneven_res["markdown"] == "\n".join(
        [
            "```tsv",
            "항목\t금액\t비고",
            "인건비\t1000000\t",
            "```",
        ]
    )

    # Comma or braces in header -> fallback to ```tsv verbatim
    comma_header_ir = DocIR(
        blocks=[
            TableBlock(
                has_header=True,
                rows=[
                    [
                        TableCell(text="항목", is_header=True),
                        TableCell(text="금액(원, VAT별도)", is_header=True),
                    ],
                    [TableCell(text="인건비"), TableCell(text="1000000")],
                ],
            )
        ]
    )
    comma_res = serialize_doc_ir(comma_header_ir, ConvertOptions(table_format="toon"))
    assert comma_res["markdown"] == "\n".join(
        [
            "```tsv",
            "항목\t금액(원, VAT별도)",
            "인건비\t1000000",
            "```",
        ]
    )
    assert "table[" not in comma_res["markdown"]

    # Multi-span table -> fallback to ```tsv
    span_ir = DocIR(
        blocks=[
            TableBlock(
                rows=[
                    [
                        TableCell(text="구분", colspan=2, is_header=True),
                        TableCell(text="금액", is_header=True),
                    ],
                    [TableCell(text="1부"), TableCell(text="인건비"), TableCell(text="1000000")],
                ]
            )
        ]
    )
    span_res = serialize_doc_ir(span_ir, ConvertOptions(table_format="toon"))
    assert "```tsv" in span_res["markdown"]
    assert "table[" not in span_res["markdown"]


def test_serializer_additional_parity() -> None:
    ir = DocIR(
        meta={"title": "분기 실적", "fileName": "report.xlsx", "sheetCount": 2},
        blocks=[
            HeadingBlock(level=1, text="요약 보고"),
            ParagraphBlock(
                text="====================\n\n\n\n본문입니다.\n\nPage 1 of 2\n\n--------------------"
            ),
            TableBlock(
                sheet_name="요약",
                rows=[
                    [TableCell(text="분기"), TableCell(text="매출")],
                    [TableCell(text="Q1"), TableCell(text="100|200")],
                ],
            ),
            TableBlock(
                sheet_name="숨김시트",
                is_hidden=True,
                rows=[[TableCell(text="내부")], [TableCell(text="비밀")]],
            ),
            ParagraphBlock(text="발표자 메모", is_speaker_note=True),
        ],
    )

    res = serialize_doc_ir(
        ir,
        ConvertOptions(
            table_format="markdown",
            include_meta=True,
            include_hidden_sheets=False,
            include_speaker_notes=False,
        ),
    )

    assert res["markdown"] == "\n\n".join(
        [
            "---\ntitle: 분기 실적\nfileName: report.xlsx\nsheetCount: 2\n---",
            "# 요약 보고",
            "본문입니다.",
            "### 요약\n\n| 분기 | 매출 |\n| --- | --- |\n| Q1 | 100\\|200 |",
        ]
    )
    assert estimate_tokens("") == 0
    assert estimate_tokens("안녕하세요") == math.ceil(5 * 1.1)
    assert estimate_tokens("Hello world") == 4

    # Section, List, Code, and TOON quoting parity
    complex_ir = DocIR(
        meta={"title": "예산: 2026", "draft": True, "empty": ""},
        blocks=[
            SectionBlock(
                title="세부 사항",
                blocks=[
                    ListBlock(ordered=True, items=["첫째", "   ", "둘째"]),
                    CodeBlock(language="python", text="x = 1\r\ny = 2"),
                    TableBlock(
                        has_header=True,
                        rows=[
                            [TableCell(text="항목"), TableCell(text="메모")],
                            [TableCell(text="A, B"), TableCell(text='say "hi"')],
                        ],
                    ),
                ],
            )
        ],
    )
    complex_res = serialize_doc_ir(
        complex_ir,
        ConvertOptions(table_format="toon", include_meta=True),
    )
    assert complex_res["markdown"] == "\n\n".join(
        [
            '---\ntitle: "예산: 2026"\ndraft: true\nempty: ""\n---',
            "## 세부 사항",
            "1. 첫째\n2. 둘째",
            "```python\nx = 1\ny = 2\n```",
            'table[1]{항목,메모}:\n  "A, B","say ""hi"""',
        ]
    )


def test_winrt_ocr_korean_text() -> None:
    assert isinstance(is_winrt_ocr_available(), bool)

    doc = fitz.open()
    page = doc.new_page(width=400, height=160)
    page.insert_text((40, 95), "TEST 1234", fontsize=40, color=(0, 0, 0))
    png_bytes = page.get_pixmap(dpi=200).tobytes("png")
    doc.close()

    extracted = ocr_image_bytes(png_bytes, lang="ko")
    assert isinstance(extracted, str)
    if is_winrt_ocr_available():
        normalized = " ".join(extracted.split())
        assert "TEST" in normalized
        assert "1234" in normalized

    # Invalid bytes must fail gracefully with empty string
    assert ocr_image_bytes(b"", lang="ko") == ""
