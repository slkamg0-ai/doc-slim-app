import type {
  ConvertOptions,
  DocBlock,
  DocIR,
  DocMeta,
  SerializeResult,
  TableBlock,
} from './ir';
import { estimateTokens } from './tokens';

interface ExpandedTable {
  grid: string[][];
  hasMultiSpan: boolean;
  isIrregular: boolean;
  hasMultiHeaderRow: boolean;
}

const DECORATIVE_LINE_RE = /^[ \t]*(?:={4,}|-{4,}|_{4,}|\*{4,}|~{4,})[ \t]*$/gm;
const PDF_PAGE_MARKER_RE = /^[ \t]*(?:page\s+\d+(?:\s+of\s+\d+)?|-\s*\d+\s*-)[ \t]*$/gim;

function normalizeCellText(text: string): string {
  return text.replace(/[\t\r\n]+/g, ' ').replace(/ {2,}/g, ' ').trim();
}

function cleanTextContent(text: string, cleanPdfNoise: boolean): string {
  let cleaned = text.replace(/\r\n/g, '\n');
  cleaned = cleaned.replace(DECORATIVE_LINE_RE, '');
  if (cleanPdfNoise) {
    cleaned = cleaned.replace(PDF_PAGE_MARKER_RE, '');
    cleaned = cleaned
      .split('\n')
      .map((line) => line.replace(/[ \t]+$/g, ''))
      .join('\n');
  }
  return cleaned.replace(/\n{3,}/g, '\n\n').trim();
}

function expandTableGrid(table: TableBlock): ExpandedTable {
  const placed: (string | undefined)[][] = [];
  let hasMultiSpan = false;
  let hasMultiHeaderRow = false;
  const rowWidths: number[] = [];

  for (let r = 0; r < table.rows.length; r++) {
    const row = table.rows[r];
    if (!placed[r]) placed[r] = [];
    let c = 0;

    for (const cell of row) {
      while (placed[r][c] !== undefined) {
        c++;
      }

      const rs = Math.max(1, Math.floor(cell.rowspan ?? 1));
      const cs = Math.max(1, Math.floor(cell.colspan ?? 1));
      if (rs > 1 || cs > 1) hasMultiSpan = true;
      if (r > 0 && cell.isHeader) hasMultiHeaderRow = true;

      const normalized = normalizeCellText(cell.text);
      for (let dr = 0; dr < rs; dr++) {
        const targetRow = r + dr;
        if (!placed[targetRow]) placed[targetRow] = [];
        for (let dc = 0; dc < cs; dc++) {
          placed[targetRow][c + dc] = dr === 0 && dc === 0 ? normalized : '';
        }
      }
      c += cs;
    }

    rowWidths.push(Math.max(c, placed[r].length));
  }

  const maxCols = rowWidths.length > 0 ? Math.max(...rowWidths) : 0;
  const isIrregular =
    maxCols === 0 || rowWidths.some((width) => width !== maxCols);

  const grid = placed.map((row) => {
    const dense: string[] = [];
    for (let col = 0; col < maxCols; col++) {
      dense.push(row[col] ?? '');
    }
    return dense;
  });

  return { grid, hasMultiSpan, isIrregular, hasMultiHeaderRow };
}

function stripEmptyRowsAndCols(grid: string[][]): string[][] {
  const nonEmptyRows = grid.filter((row) => row.some((cell) => cell !== ''));
  if (nonEmptyRows.length === 0) return [];

  const colCount = nonEmptyRows[0].length;
  const keepCols: number[] = [];
  for (let c = 0; c < colCount; c++) {
    if (nonEmptyRows.some((row) => row[c] !== '')) {
      keepCols.push(c);
    }
  }
  if (keepCols.length === 0) return [];

  return nonEmptyRows.map((row) => keepCols.map((c) => row[c]));
}

function isToonEligible(
  table: TableBlock,
  grid: string[][],
  meta: Omit<ExpandedTable, 'grid'>,
): boolean {
  if (meta.hasMultiSpan || meta.isIrregular || meta.hasMultiHeaderRow) {
    return false;
  }
  if (table.hasHeader === false) return false;
  if (grid.length < 2) return false;
  return (
    grid[0].length > 0 &&
    grid[0].every((header) => header.length > 0 && !/[{},]/.test(header))
  );
}

function renderTsv(grid: string[][]): string {
  const body = grid.map((row) => row.join('\t')).join('\n');
  return `\`\`\`tsv\n${body}\n\`\`\``;
}

function escapeMarkdownCell(cell: string): string {
  return cell.replace(/\|/g, '\\|');
}

function renderMarkdownTable(grid: string[][]): string {
  if (grid.length === 0) return '';
  const header = grid[0];
  const headerLine = `| ${header.map(escapeMarkdownCell).join(' | ')} |`;
  const sepLine = `| ${header.map(() => '---').join(' | ')} |`;
  const dataLines = grid
    .slice(1)
    .map((row) => `| ${row.map(escapeMarkdownCell).join(' | ')} |`);
  return [headerLine, sepLine, ...dataLines].join('\n');
}

function formatToonValue(value: string): string {
  if (
    value.includes(',') ||
    value.includes('"') ||
    value.startsWith(' ') ||
    value.endsWith(' ')
  ) {
    return `"${value.replace(/"/g, '""')}"`;
  }
  return value;
}

function renderToon(grid: string[][]): string {
  const headers = grid[0];
  const dataRows = grid.slice(1);
  const headerLine = `table[${dataRows.length}]{${headers.join(',')}}:`;
  const rowLines = dataRows.map(
    (row) => `  ${row.map(formatToonValue).join(',')}`,
  );
  return [headerLine, ...rowLines].join('\n');
}

function serializeTable(table: TableBlock, opts: ConvertOptions): string {
  const expanded = expandTableGrid(table);
  const grid = opts.removeEmptyRows
    ? stripEmptyRowsAndCols(expanded.grid)
    : expanded.grid;

  if (grid.length === 0) return '';

  let renderedTable: string;
  if (opts.tableFormat === 'markdown') {
    renderedTable = renderMarkdownTable(grid);
  } else if (
    opts.tableFormat === 'toon' &&
    isToonEligible(table, grid, expanded)
  ) {
    renderedTable = renderToon(grid);
  } else {
    renderedTable = renderTsv(grid);
  }

  const parts: string[] = [];
  if (table.sheetName) parts.push(`### ${table.sheetName}`);
  if (table.caption) parts.push(`**${table.caption}**`);
  parts.push(renderedTable);
  return parts.join('\n\n');
}

function serializeBlock(block: DocBlock, opts: ConvertOptions): string {
  switch (block.type) {
    case 'heading': {
      const text = cleanTextContent(block.text, opts.cleanPdfNoise);
      if (!text) return '';
      return `${'#'.repeat(block.level)} ${text}`;
    }
    case 'paragraph': {
      if (block.isSpeakerNote && !opts.includeSpeakerNotes) return '';
      return cleanTextContent(block.text, opts.cleanPdfNoise);
    }
    case 'list': {
      const lines = block.items
        .map((item) => cleanTextContent(item, opts.cleanPdfNoise))
        .filter((item) => item.length > 0)
        .map((item, idx) => (block.ordered ? `${idx + 1}. ${item}` : `- ${item}`));
      return lines.join('\n');
    }
    case 'code': {
      const lang = block.language ?? '';
      return `\`\`\`${lang}\n${block.text.replace(/\r\n/g, '\n')}\n\`\`\``;
    }
    case 'table': {
      if (block.isHidden && !opts.includeHiddenSheets) return '';
      return serializeTable(block, opts);
    }
    case 'section': {
      if (block.isHidden && !opts.includeHiddenSheets) return '';
      if (block.isSpeakerNote && !opts.includeSpeakerNotes) return '';
      const inner = block.blocks
        .map((child) => serializeBlock(child, opts))
        .filter((part) => part.length > 0);
      if (block.title) {
        const title = cleanTextContent(block.title, opts.cleanPdfNoise);
        if (title) inner.unshift(`## ${title}`);
      }
      return inner.join('\n\n');
    }
  }
}

function formatYamlScalar(value: string | number | boolean): string {
  if (typeof value === 'number' || typeof value === 'boolean') {
    return String(value);
  }
  if (
    value === '' ||
    /^[-?:,[\]{}#&*!|>'"%@`]|:\s|\s#|\n|\r|^\s|\s$/.test(value) ||
    /^(?:true|false|null|~)$/i.test(value)
  ) {
    return JSON.stringify(value);
  }
  return value;
}

function formatYamlFrontmatter(meta?: DocMeta): string {
  if (!meta) return '';
  const entries = Object.entries(meta).filter(
    (entry): entry is [string, string | number | boolean] =>
      entry[1] !== undefined,
  );
  if (entries.length === 0) return '';

  const lines = entries.map(
    ([key, val]) => `${key}: ${formatYamlScalar(val)}`,
  );
  return `---\n${lines.join('\n')}\n---`;
}

function serializeRawBaselineBlock(block: DocBlock): string {
  switch (block.type) {
    case 'heading':
      return `${'#'.repeat(block.level)} ${block.text}`;
    case 'paragraph':
      return block.text;
    case 'list':
      return block.items
        .map((item, idx) => (block.ordered ? `${idx + 1}. ${item}` : `- ${item}`))
        .join('\n');
    case 'code':
      return `\`\`\`${block.language ?? ''}\n${block.text}\n\`\`\``;
    case 'table': {
      const { grid } = expandTableGrid(block);
      const tableMd = renderMarkdownTable(grid);
      const prefix = [
        block.sheetName ? `### ${block.sheetName}` : '',
        block.caption ? `**${block.caption}**` : '',
      ].filter(Boolean);
      return [...prefix, tableMd].filter(Boolean).join('\n\n');
    }
    case 'section': {
      const inner = block.blocks
        .map(serializeRawBaselineBlock)
        .filter((part) => part.length > 0);
      if (block.title) inner.unshift(`## ${block.title}`);
      return inner.join('\n\n');
    }
  }
}

function computeBaselineTokens(ir: DocIR): number {
  const baselineText = ir.blocks
    .map(serializeRawBaselineBlock)
    .filter((part) => part.length > 0)
    .join('\n\n');
  const structuredBaselineTokens = estimateTokens(baselineText);
  const rawTokens = ir.rawText ? estimateTokens(ir.rawText) : 0;
  return Math.max(structuredBaselineTokens, rawTokens);
}

/**
 * Serializes a DocIR tree into optimized Markdown / TSV / TOON output
 * and computes before/after token estimates and reduction percentage.
 */
export function serializeDocIR(
  ir: DocIR,
  opts: ConvertOptions,
): SerializeResult {
  const sections: string[] = [];

  if (opts.includeMeta) {
    const frontmatter = formatYamlFrontmatter(ir.meta);
    if (frontmatter) sections.push(frontmatter);
  }

  for (const block of ir.blocks) {
    const rendered = serializeBlock(block, opts);
    if (rendered.length > 0) {
      sections.push(rendered);
    }
  }

  const markdown = sections.join('\n\n');
  const beforeTokens = computeBaselineTokens(ir);
  const afterTokens = estimateTokens(markdown);
  const reductionPct =
    beforeTokens <= 0
      ? 0
      : Math.max(
          0,
          Math.min(
            100,
            Math.round(((beforeTokens - afterTokens) / beforeTokens) * 1000) /
              10,
          ),
        );

  return {
    markdown,
    beforeTokens,
    afterTokens,
    reductionPct,
  };
}
