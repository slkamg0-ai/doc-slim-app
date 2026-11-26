"""Core Intermediate Representation (IR) models matching web/src/core/ir.ts."""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Literal, Union

TableFormat = Literal["tsv", "markdown", "toon"]
OutputMode = Literal["smart", "all-md"]
ExistingModernAction = Literal["keep", "to-md"]


@dataclass
class ConvertOptions:
    table_format: TableFormat = "tsv"
    clean_pdf_noise: bool = True
    remove_empty_rows: bool = True
    include_meta: bool = False
    include_hidden_sheets: bool = False
    include_speaker_notes: bool = True
    output_mode: OutputMode = "all-md"
    existing_modern_action: ExistingModernAction = "keep"


DEFAULT_CONVERT_OPTIONS = ConvertOptions()


@dataclass
class TableCell:
    text: str
    rowspan: int | None = None
    colspan: int | None = None
    is_header: bool | None = None


@dataclass
class TableBlock:
    rows: list[list[TableCell]] = field(default_factory=list)
    caption: str | None = None
    sheet_name: str | None = None
    is_hidden: bool | None = None
    has_header: bool | None = None
    type: Literal["table"] = "table"


@dataclass
class HeadingBlock:
    level: Literal[1, 2, 3, 4, 5, 6]
    text: str
    type: Literal["heading"] = "heading"


@dataclass
class ParagraphBlock:
    text: str
    is_speaker_note: bool | None = None
    type: Literal["paragraph"] = "paragraph"


@dataclass
class ListBlock:
    items: list[str] = field(default_factory=list)
    ordered: bool | None = None
    type: Literal["list"] = "list"


@dataclass
class CodeBlock:
    text: str
    language: str | None = None
    type: Literal["code"] = "code"


@dataclass
class SectionBlock:
    blocks: list["DocBlock"] = field(default_factory=list)
    title: str | None = None
    is_hidden: bool | None = None
    is_speaker_note: bool | None = None
    type: Literal["section"] = "section"


DocBlock = Union[
    HeadingBlock,
    ParagraphBlock,
    ListBlock,
    CodeBlock,
    TableBlock,
    SectionBlock,
]

DocMeta = dict[str, str | int | float | bool | None]


@dataclass
class DocIR:
    blocks: list[DocBlock] = field(default_factory=list)
    meta: DocMeta | None = None
    raw_text: str | None = None
