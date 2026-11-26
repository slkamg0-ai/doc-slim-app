export type TableFormat = 'tsv' | 'markdown' | 'toon';
export type OutputMode = 'smart' | 'all-md';
export type ExistingModernAction = 'keep' | 'to-md';

export interface ConvertOptions {
  tableFormat: TableFormat;
  cleanPdfNoise: boolean;
  removeEmptyRows: boolean;
  includeMeta: boolean;
  includeHiddenSheets: boolean;
  includeSpeakerNotes: boolean;
  outputMode?: OutputMode;
  existingModernAction?: ExistingModernAction;
}

export const DEFAULT_CONVERT_OPTIONS: ConvertOptions = {
  tableFormat: 'tsv',
  cleanPdfNoise: true,
  removeEmptyRows: true,
  includeMeta: false,
  includeHiddenSheets: false,
  includeSpeakerNotes: true,
  outputMode: 'all-md',
  existingModernAction: 'keep',
};

export interface TableCell {
  text: string;
  rowspan?: number;
  colspan?: number;
  isHeader?: boolean;
}

export interface TableBlock {
  type: 'table';
  caption?: string;
  sheetName?: string;
  isHidden?: boolean;
  hasHeader?: boolean;
  rows: TableCell[][];
}

export interface HeadingBlock {
  type: 'heading';
  level: 1 | 2 | 3 | 4 | 5 | 6;
  text: string;
}

export interface ParagraphBlock {
  type: 'paragraph';
  text: string;
  isSpeakerNote?: boolean;
}

export interface ListBlock {
  type: 'list';
  ordered?: boolean;
  items: string[];
}

export interface CodeBlock {
  type: 'code';
  language?: string;
  text: string;
}

export interface SectionBlock {
  type: 'section';
  title?: string;
  isHidden?: boolean;
  isSpeakerNote?: boolean;
  blocks: DocBlock[];
}

export type DocBlock =
  | HeadingBlock
  | ParagraphBlock
  | ListBlock
  | CodeBlock
  | TableBlock
  | SectionBlock;

export interface DocMeta {
  title?: string;
  fileName?: string;
  fileType?: string;
  author?: string;
  pageCount?: number;
  sheetCount?: number;
  slideCount?: number;
  [key: string]: string | number | boolean | undefined;
}

export interface DocIR {
  meta?: DocMeta;
  rawText?: string;
  blocks: DocBlock[];
}

export interface SerializeResult {
  markdown: string;
  beforeTokens: number;
  afterTokens: number;
  reductionPct: number;
}
