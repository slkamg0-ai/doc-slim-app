import type { ConvertOptions, DocIR } from '../core/ir';
import { serializeDocIR } from '../core/serializer';
import { parseEml, parseEpub, parseRtf } from './richTextParsers';
import { parseTextLike } from './textParsers';

export interface ConvertResult {
  filename: string;
  relativePath: string;
  status: 'ok' | 'warning' | 'error';
  statusNote?: string;
  markdown: string;
  beforeTokens: number;
  afterTokens: number;
  reductionPct: number;
  recommendLocal?: boolean;
}

export interface BrowserParserOutput {
  ir: DocIR;
  status?: 'ok' | 'warning';
  statusNote?: string;
  recommendLocal?: boolean;
}

export type BinaryParserFn = (
  filename: string,
  ext: string,
  buf: ArrayBuffer,
  opts: ConvertOptions,
) => Promise<BrowserParserOutput>;

/**
 * Extension hooks populated by Task 3 (`officeParsers`, `hwpParsers`, `pdfParser`).
 */
export interface BrowserParserHooks {
  officeParsers?: BinaryParserFn;
  hwpParsers?: BinaryParserFn;
  pdfParser?: BinaryParserFn;
}

const parserHooks: BrowserParserHooks = {};

export function registerBrowserParserHooks(hooks: BrowserParserHooks): void {
  Object.assign(parserHooks, hooks);
}

const TEXT_LIKE_EXTS = new Set([
  '.txt',
  '.md',
  '.markdown',
  '.log',
  '.csv',
  '.tsv',
  '.json',
  '.jsonl',
  '.ndjson',
  '.yaml',
  '.yml',
  '.xml',
  '.html',
  '.htm',
  '.xhtml',
  '.ts',
  '.tsx',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
  '.py',
  '.java',
  '.c',
  '.cpp',
  '.cc',
  '.h',
  '.hpp',
  '.cs',
  '.go',
  '.rs',
  '.rb',
  '.php',
  '.sh',
  '.bash',
  '.zsh',
  '.ps1',
  '.sql',
  '.css',
  '.scss',
  '.less',
  '.ini',
  '.cfg',
  '.conf',
  '.toml',
  '.env',
]);

const OFFICE_EXTS = new Set(['.docx', '.xlsx', '.xlsm', '.xls', '.ods', '.pptx']);
const HWP_EXTS = new Set(['.hwpx', '.hwp']);
const PDF_EXTS = new Set(['.pdf']);
const LEGACY_LOCAL_EXTS = new Set(['.doc', '.ppt']);

const IGNORED_DIR_SEGMENTS = new Set(['.git', 'node_modules']);
const IGNORED_FILENAMES = new Set(['.ds_store', 'thumbs.db']);

export function isIgnoredPath(relativePath: string): boolean {
  const normalized = relativePath.replace(/\\/g, '/').trim();
  if (!normalized) return false;

  const segments = normalized.split('/').filter(Boolean);
  if (segments.length === 0) return false;

  for (const seg of segments) {
    if (IGNORED_DIR_SEGMENTS.has(seg)) {
      return true;
    }
  }

  const basename = segments[segments.length - 1];
  if (basename.startsWith('~$')) return true;
  if (IGNORED_FILENAMES.has(basename.toLowerCase())) return true;

  return false;
}

function getExtension(filename: string): string {
  const clean = filename.split(/[\\/]/).pop() ?? filename;
  const lower = clean.toLowerCase();
  if (TEXT_LIKE_EXTS.has(lower)) return lower;
  const dotIdx = lower.lastIndexOf('.');
  if (dotIdx <= 0) return '';
  return lower.slice(dotIdx);
}

function buildResultFromIR(
  filename: string,
  relativePath: string,
  ir: DocIR,
  opts: ConvertOptions,
  status: 'ok' | 'warning' = 'ok',
  statusNote?: string,
  recommendLocal?: boolean,
): ConvertResult {
  const serialized = serializeDocIR(ir, opts);
  return {
    filename,
    relativePath,
    status,
    ...(statusNote ? { statusNote } : {}),
    markdown: serialized.markdown,
    beforeTokens: serialized.beforeTokens,
    afterTokens: serialized.afterTokens,
    reductionPct: serialized.reductionPct,
    ...(recommendLocal !== undefined ? { recommendLocal } : {}),
  };
}

function buildWarningResult(
  filename: string,
  relativePath: string,
  statusNote: string,
  recommendLocal?: boolean,
): ConvertResult {
  return {
    filename,
    relativePath,
    status: 'warning',
    statusNote,
    markdown: '',
    beforeTokens: 0,
    afterTokens: 0,
    reductionPct: 0,
    ...(recommendLocal !== undefined ? { recommendLocal } : {}),
  };
}

export async function convertFileInBrowser(
  file: File,
  relativePath: string,
  opts: ConvertOptions,
): Promise<ConvertResult> {
  const filename = file.name;
  const ext = getExtension(filename);

  try {
    if (TEXT_LIKE_EXTS.has(ext)) {
      const text = await file.text();
      const ir = parseTextLike(filename, ext, text);
      return buildResultFromIR(filename, relativePath, ir, opts);
    }

    if (ext === '.eml') {
      const raw = await file.text();
      const ir = parseEml(filename, raw);
      return buildResultFromIR(filename, relativePath, ir, opts);
    }

    if (ext === '.rtf') {
      const raw = await file.text();
      const ir = parseRtf(filename, raw);
      return buildResultFromIR(filename, relativePath, ir, opts);
    }

    if (ext === '.epub') {
      const buf = await file.arrayBuffer();
      const ir = await parseEpub(filename, buf);
      return buildResultFromIR(filename, relativePath, ir, opts);
    }

    if (OFFICE_EXTS.has(ext)) {
      const buf = await file.arrayBuffer();
      if (parserHooks.officeParsers) {
        const out = await parserHooks.officeParsers(filename, ext, buf, opts);
        return buildResultFromIR(
          filename,
          relativePath,
          out.ir,
          opts,
          out.status ?? 'ok',
          out.statusNote,
          out.recommendLocal,
        );
      }
      const { parseDocx, parsePptx, parseSpreadsheet } = await import('./officeParsers');
      const ir =
        ext === '.docx'
          ? await parseDocx(filename, buf)
          : ext === '.pptx'
            ? await parsePptx(filename, buf, opts)
            : await parseSpreadsheet(filename, buf, opts);
      return buildResultFromIR(filename, relativePath, ir, opts);
    }

    if (HWP_EXTS.has(ext)) {
      const buf = await file.arrayBuffer();
      if (parserHooks.hwpParsers) {
        const out = await parserHooks.hwpParsers(filename, ext, buf, opts);
        return buildResultFromIR(
          filename,
          relativePath,
          out.ir,
          opts,
          out.status ?? 'ok',
          out.statusNote,
          out.recommendLocal,
        );
      }
      const { parseHwpx, parseHwpV5 } = await import('./hwpParsers');
      if (ext === '.hwpx') {
        const ir = await parseHwpx(filename, buf);
        return buildResultFromIR(filename, relativePath, ir, opts);
      }
      const out = await parseHwpV5(filename, buf);
      const hasBlocks = out.ir.blocks.length > 0;
      return buildResultFromIR(
        filename,
        relativePath,
        out.ir,
        opts,
        hasBlocks ? 'ok' : 'warning',
        out.recommendLocal
          ? 'HWP 바이너리 문서 — 로컬 엔진 연결 시 표·서식 완전 변환 지원'
          : undefined,
        out.recommendLocal,
      );
    }

    if (PDF_EXTS.has(ext)) {
      const buf = await file.arrayBuffer();
      if (parserHooks.pdfParser) {
        const out = await parserHooks.pdfParser(filename, ext, buf, opts);
        return buildResultFromIR(
          filename,
          relativePath,
          out.ir,
          opts,
          out.status ?? 'ok',
          out.statusNote,
          out.recommendLocal,
        );
      }
      const { parsePdfBrowser } = await import('./pdfParser');
      const out = await parsePdfBrowser(filename, buf, opts);
      return buildResultFromIR(
        filename,
        relativePath,
        out.ir,
        opts,
        out.warning ? 'warning' : 'ok',
        out.warning,
      );
    }

    if (LEGACY_LOCAL_EXTS.has(ext)) {
      return buildWarningResult(
        filename,
        relativePath,
        `Legacy binary format (${ext}) requires local CLI conversion`,
        true,
      );
    }

    return buildWarningResult(
      filename,
      relativePath,
      `Unsupported file extension: ${ext || '(none)'}`,
    );
  } catch (err) {
    return {
      filename,
      relativePath,
      status: 'error',
      statusNote: err instanceof Error ? err.message : String(err),
      markdown: '',
      beforeTokens: 0,
      afterTokens: 0,
      reductionPct: 0,
    };
  }
}
