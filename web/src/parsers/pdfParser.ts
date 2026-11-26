import type { ConvertOptions, DocBlock, DocIR, DocMeta, ParagraphBlock } from '../core/ir';

export interface PdfTextSpan {
  str: string;
  x: number;
  y: number;
  width?: number;
  height?: number;
  hasEOL?: boolean;
}

const SCANNED_PDF_WARNING =
  '스캔본(텍스트 없음) — 로컬 엔진 연결 시 한국어 OCR 지원';

const STANDALONE_PAGE_NUMBER_RES = [
  /^\d{1,4}$/,
  /^-\s*\d{1,4}\s*-$/,
  /^page\s+\d+(?:\s*(?:of|\/)\s*\d+)?$/i,
  /^\d{1,4}\s*\/\s*\d{1,4}$/,
  /^(?:제\s*)?\d{1,4}\s*쪽$/,
  /^p\.?\s*\d{1,4}$/i,
];

const DECORATIVE_LINE_RE = /^(?:={4,}|-{4,}|_{4,}|\*{4,}|~{4,})$/;
const SENTENCE_END_RE = /[.!?。！？…:;]["')\]”’]?$/;
const NEW_BLOCK_START_RE =
  /^(?:[-*•▪◦‣]|\d+[.)]|\(\d+\)|[가-힣][.)]|[①-⑳]|#{1,6})\s/;
const HEADING_LIKE_RE =
  /^(?:제\s*\d+\s*[장절조항]|#{1,6}\s|\d+(?:\.\d+)*\s+\S)/;

function computeMedian(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? sorted[mid]
    : (sorted[mid - 1] + sorted[mid]) / 2;
}

/**
 * Reconstructs visual text lines from PDF (x, y) text spans.
 */
export function reconstructPdfPageLines(spans: PdfTextSpan[]): string[] {
  const nonEmpty = spans.filter((s) => s.str.length > 0);
  if (nonEmpty.length === 0) return [];

  const heights = nonEmpty
    .map((s) => s.height ?? 0)
    .filter((h) => Number.isFinite(h) && h > 0);
  const medianHeight = computeMedian(heights) || 10;
  const yTolerance = Math.max(2, medianHeight * 0.45);

  const sortedByY = [...nonEmpty].sort((a, b) =>
    b.y !== a.y ? b.y - a.y : a.x - b.x,
  );

  interface LineCluster {
    refY: number;
    items: PdfTextSpan[];
  }

  const clusters: LineCluster[] = [];
  for (const span of sortedByY) {
    const last = clusters[clusters.length - 1];
    if (last && Math.abs(span.y - last.refY) <= yTolerance) {
      last.items.push(span);
    } else {
      clusters.push({ refY: span.y, items: [span] });
    }
  }

  const lines: string[] = [];
  for (const cluster of clusters) {
    cluster.items.sort((a, b) => a.x - b.x);
    let line = '';
    let cursorEnd = 0;

    for (let i = 0; i < cluster.items.length; i++) {
      const span = cluster.items[i];
      if (i === 0) {
        line = span.str;
        cursorEnd = span.x + (span.width ?? 0);
        continue;
      }

      const prev = cluster.items[i - 1];
      const hasWidths =
        prev.width !== undefined && span.width !== undefined;
      const fontH =
        span.height && span.height > 0 ? span.height : medianHeight;
      const gap = span.x - cursorEnd;

      const needsSpace =
        !line.endsWith(' ') &&
        !span.str.startsWith(' ') &&
        (hasWidths ? gap > Math.max(1.2, fontH * 0.16) : true);

      if (needsSpace) {
        line += ' ';
      }
      line += span.str;
      cursorEnd = Math.max(cursorEnd, span.x + (span.width ?? 0));
    }

    const normalized = line.replace(/[ \t]+/g, ' ').trim();
    if (normalized) {
      lines.push(normalized);
    }
  }

  return lines;
}

function isStandalonePageNumber(line: string): boolean {
  const trimmed = line.trim();
  return STANDALONE_PAGE_NUMBER_RES.some((re) => re.test(trimmed));
}

function normalizeEdgeKey(line: string): string {
  return line.replace(/[ \t]+/g, ' ').trim();
}

function normalizeDigitKey(line: string): string {
  return normalizeEdgeKey(line).replace(/\d+/g, '#');
}

function shouldMergeWrappedLines(prev: string, curr: string): boolean {
  if (SENTENCE_END_RE.test(prev)) return false;
  if (NEW_BLOCK_START_RE.test(curr)) return false;
  if (HEADING_LIKE_RE.test(prev) && prev.length < 40) return false;
  if (HEADING_LIKE_RE.test(curr)) return false;
  return true;
}

function mergeWrappedLines(lines: string[]): string[] {
  const merged: string[] = [];
  for (const line of lines) {
    if (merged.length === 0) {
      merged.push(line);
      continue;
    }

    const prev = merged[merged.length - 1];
    if (shouldMergeWrappedLines(prev, line)) {
      if (/[a-zA-Z]{2}-$/.test(prev) && /^[a-zA-Z]/.test(line)) {
        merged[merged.length - 1] = prev.slice(0, -1) + line;
      } else {
        merged[merged.length - 1] = `${prev} ${line}`;
      }
    } else {
      merged.push(line);
    }
  }
  return merged;
}

/**
 * Cleans multi-page PDF lines when cleanNoise is true:
 * removes repeated header/footer lines (>= 50% of pages), standalone page numbers,
 * decorative lines, and merges mid-sentence line wraps.
 */
export function cleanPdfPages(
  pages: string[][],
  cleanNoise: boolean,
): string[][] {
  if (!cleanNoise) {
    return pages.map((p) => [...p]);
  }

  const repeatedExact = new Set<string>();
  const repeatedDigitNorm = new Set<string>();

  if (pages.length >= 2) {
    const exactCounts = new Map<string, number>();
    const digitCounts = new Map<string, number>();
    const threshold = Math.max(2, Math.ceil(pages.length * 0.5));

    for (const page of pages) {
      const seenExact = new Set<string>();
      const seenDigit = new Set<string>();
      const edgeIndices = new Set<number>();
      for (let i = 0; i < Math.min(2, page.length); i++) edgeIndices.add(i);
      for (let i = Math.max(0, page.length - 2); i < page.length; i++) {
        edgeIndices.add(i);
      }

      for (const idx of edgeIndices) {
        const line = page[idx];
        const exactKey = normalizeEdgeKey(line);
        if (exactKey && !seenExact.has(exactKey)) {
          seenExact.add(exactKey);
          exactCounts.set(exactKey, (exactCounts.get(exactKey) ?? 0) + 1);
        }
        if (exactKey.length > 0 && exactKey.length <= 120) {
          const digitKey = normalizeDigitKey(exactKey);
          if (!seenDigit.has(digitKey)) {
            seenDigit.add(digitKey);
            digitCounts.set(digitKey, (digitCounts.get(digitKey) ?? 0) + 1);
          }
        }
      }
    }

    for (const [k, count] of exactCounts) {
      if (count >= threshold) repeatedExact.add(k);
    }
    for (const [k, count] of digitCounts) {
      if (count >= threshold) repeatedDigitNorm.add(k);
    }
  }

  return pages.map((page) => {
    const filtered: string[] = [];
    for (let i = 0; i < page.length; i++) {
      const line = page[i].trim();
      if (!line) continue;
      if (isStandalonePageNumber(line) || DECORATIVE_LINE_RE.test(line)) {
        continue;
      }

      const isEdge = i < 3 || i >= page.length - 3;
      if (isEdge) {
        const exactKey = normalizeEdgeKey(line);
        const digitKey = normalizeDigitKey(line);
        if (
          repeatedExact.has(exactKey) ||
          (exactKey.length <= 120 && repeatedDigitNorm.has(digitKey))
        ) {
          continue;
        }
      }

      filtered.push(line);
    }

    return mergeWrappedLines(filtered);
  });
}

/**
 * Lazy-loads pdfjs-dist and extracts reconstructed text from a PDF buffer.
 * Returns a scanned-PDF warning when fewer than 20 non-whitespace characters are present.
 */
export async function parsePdfBrowser(
  filename: string,
  buf: ArrayBuffer,
  opts: ConvertOptions,
): Promise<{ ir: DocIR; warning?: string }> {
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');

  if (
    typeof window !== 'undefined' &&
    typeof Worker !== 'undefined' &&
    !pdfjs.GlobalWorkerOptions.workerSrc
  ) {
    try {
      // @ts-expect-error Vite ?url asset import resolves worker script at bundle time
      const workerUrlMod = await import('pdfjs-dist/legacy/build/pdf.worker.mjs?url');
      const workerUrl = (workerUrlMod as { default?: string }).default;
      if (workerUrl) {
        pdfjs.GlobalWorkerOptions.workerSrc = workerUrl;
      }
    } catch {
      // Fallback: pdfjs handles in-thread execution if worker URL cannot be resolved
    }
  }

  const loadingTask = pdfjs.getDocument({
    data: new Uint8Array(buf),
    verbosity: 0,
  });
  const pdf = await loadingTask.promise;

  try {
    let title: string | undefined;
    let author: string | undefined;
    try {
      const metaResult = await pdf.getMetadata();
      const info = metaResult?.info as Record<string, unknown> | undefined;
      if (typeof info?.Title === 'string' && info.Title.trim()) {
        title = info.Title.trim();
      }
      if (typeof info?.Author === 'string' && info.Author.trim()) {
        author = info.Author.trim();
      }
    } catch {
      // Metadata is optional
    }

    const rawPages: string[][] = [];
    for (let pageNum = 1; pageNum <= pdf.numPages; pageNum++) {
      const page = await pdf.getPage(pageNum);
      const textContent = await page.getTextContent();
      const spans: PdfTextSpan[] = [];

      for (const item of textContent.items) {
        if ('str' in item) {
          const t = item.transform as number[];
          const derivedHeight = Math.hypot(t[2] ?? 0, t[3] ?? 0);
          spans.push({
            str: item.str,
            x: t[4] ?? 0,
            y: t[5] ?? 0,
            width: item.width,
            height: item.height > 0 ? item.height : derivedHeight,
            hasEOL: item.hasEOL,
          });
        }
      }

      rawPages.push(reconstructPdfPageLines(spans));
    }

    const rawText = rawPages
      .map((p) => p.join('\n'))
      .filter(Boolean)
      .join('\n\n');
    const nonWhitespaceCount = rawText.replace(/\s+/g, '').length;

    const processedPages = cleanPdfPages(rawPages, opts.cleanPdfNoise);
    const blocks: DocBlock[] = [];
    for (const pageLines of processedPages) {
      for (const line of pageLines) {
        blocks.push({ type: 'paragraph', text: line } satisfies ParagraphBlock);
      }
    }

    const meta: DocMeta = {
      fileName: filename,
      fileType: 'pdf',
      pageCount: pdf.numPages,
    };
    if (title) meta.title = title;
    if (author) meta.author = author;

    const ir: DocIR = {
      meta,
      rawText: rawText || undefined,
      blocks,
    };

    if (nonWhitespaceCount < 20) {
      return { ir, warning: SCANNED_PDF_WARNING };
    }

    return { ir };
  } finally {
    await pdf.destroy();
  }
}
