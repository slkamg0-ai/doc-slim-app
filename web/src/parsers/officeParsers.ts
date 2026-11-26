import type {
  ConvertOptions,
  DocBlock,
  DocIR,
  DocMeta,
  HeadingBlock,
  ParagraphBlock,
  TableBlock,
  TableCell,
} from '../core/ir';
import { decodeHtmlEntities } from './textParsers';

export interface XmlElement {
  kind: 'element';
  tag: string;
  localName: string;
  attrs: Record<string, string>;
  children: XmlNode[];
}

export interface XmlText {
  kind: 'text';
  text: string;
}

export type XmlNode = XmlElement | XmlText;

type JSZipInstance = {
  files: Record<string, { dir: boolean; async(type: 'string'): Promise<string> }>;
  file(path: string): { async(type: 'string'): Promise<string> } | null;
};

export async function loadZip(buf: ArrayBuffer): Promise<JSZipInstance> {
  const jszipMod = await import('jszip');
  const JSZip =
    (jszipMod as unknown as { default?: typeof jszipMod }).default ?? jszipMod;
  return (await JSZip.loadAsync(buf)) as unknown as JSZipInstance;
}

export function findZipEntry(zip: JSZipInstance, targetPath: string) {
  const normalized = targetPath.replace(/^\/+/, '');
  const exact = zip.file(normalized);
  if (exact) return exact;

  const lower = normalized.toLowerCase();
  for (const [key, entry] of Object.entries(zip.files)) {
    if (!entry.dir && key.toLowerCase() === lower) {
      return entry;
    }
  }
  return null;
}

export function resolveZipPath(baseFilePath: string, target: string): string {
  const clean = target.split('#')[0].split('?')[0].replace(/\\/g, '/');
  if (clean.startsWith('/')) {
    return clean.slice(1);
  }
  const baseDir = baseFilePath.includes('/')
    ? baseFilePath.slice(0, baseFilePath.lastIndexOf('/') + 1)
    : '';
  const parts: string[] = [];
  for (const seg of `${baseDir}${clean}`.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      parts.pop();
    } else {
      parts.push(seg);
    }
  }
  return parts.join('/');
}

function getLocalName(name: string): string {
  const colonIdx = name.indexOf(':');
  return colonIdx === -1 ? name : name.slice(colonIdx + 1);
}

function parseXmlAttributes(rawAttrs: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const attrRe = /([a-zA-Z_][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let m: RegExpExecArray | null;
  while ((m = attrRe.exec(rawAttrs)) !== null) {
    attrs[m[1]] = decodeHtmlEntities(m[2] ?? m[3] ?? '');
  }
  return attrs;
}

function findTagEnd(xml: string, start: number): number {
  let quote: '"' | "'" | null = null;
  for (let i = start; i < xml.length; i++) {
    const ch = xml[i];
    if (quote) {
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '>') {
      return i;
    }
  }
  return -1;
}

export function parseXmlFallback(xml: string): XmlElement {
  const root: XmlElement = {
    kind: 'element',
    tag: 'root',
    localName: 'root',
    attrs: {},
    children: [],
  };
  const stack: XmlElement[] = [root];
  const len = xml.length;
  let cursor = 0;

  const current = (): XmlElement => stack[stack.length - 1];

  while (cursor < len) {
    const lt = xml.indexOf('<', cursor);
    if (lt === -1) {
      const tail = decodeHtmlEntities(xml.slice(cursor));
      if (tail) current().children.push({ kind: 'text', text: tail });
      break;
    }

    if (lt > cursor) {
      const chunk = decodeHtmlEntities(xml.slice(cursor, lt));
      if (chunk) current().children.push({ kind: 'text', text: chunk });
    }

    if (xml.startsWith('<!--', lt)) {
      const end = xml.indexOf('-->', lt + 4);
      cursor = end === -1 ? len : end + 3;
      continue;
    }

    if (xml.startsWith('<![CDATA[', lt)) {
      const end = xml.indexOf(']]>', lt + 9);
      if (end === -1) {
        current().children.push({ kind: 'text', text: xml.slice(lt + 9) });
        break;
      }
      current().children.push({ kind: 'text', text: xml.slice(lt + 9, end) });
      cursor = end + 3;
      continue;
    }

    if (xml.startsWith('<?', lt)) {
      const end = xml.indexOf('?>', lt + 2);
      cursor = end === -1 ? len : end + 2;
      continue;
    }

    if (xml.startsWith('<!', lt)) {
      const gt = findTagEnd(xml, lt + 2);
      cursor = gt === -1 ? len : gt + 1;
      continue;
    }

    const gt = findTagEnd(xml, lt + 1);
    if (gt === -1) {
      const tail = decodeHtmlEntities(xml.slice(lt));
      if (tail) current().children.push({ kind: 'text', text: tail });
      break;
    }

    const rawTag = xml.slice(lt + 1, gt).trim();
    cursor = gt + 1;
    if (!rawTag) continue;

    if (rawTag.startsWith('/')) {
      const closing = rawTag.slice(1).trim().split(/\s+/)[0];
      const closingLocal = getLocalName(closing);
      for (let i = stack.length - 1; i >= 1; i--) {
        if (stack[i].tag === closing || stack[i].localName === closingLocal) {
          stack.length = i;
          break;
        }
      }
      continue;
    }

    const selfClosing = rawTag.endsWith('/');
    const body = selfClosing ? rawTag.slice(0, -1).trim() : rawTag;
    const spaceIdx = body.search(/\s/);
    const tagName = spaceIdx === -1 ? body : body.slice(0, spaceIdx);
    if (!tagName) continue;

    const attrPart = spaceIdx === -1 ? '' : body.slice(spaceIdx + 1);
    const elem: XmlElement = {
      kind: 'element',
      tag: tagName,
      localName: getLocalName(tagName),
      attrs: attrPart ? parseXmlAttributes(attrPart) : {},
      children: [],
    };
    current().children.push(elem);

    if (!selfClosing) {
      stack.push(elem);
    }
  }

  return root;
}

function adaptXmlDomElement(el: Element): XmlElement {
  const attrs: Record<string, string> = {};
  for (let i = 0; i < el.attributes.length; i++) {
    const a = el.attributes[i];
    attrs[a.name] = a.value;
  }

  const children: XmlNode[] = [];
  for (let i = 0; i < el.childNodes.length; i++) {
    const child = el.childNodes[i];
    if (child.nodeType === 3 || child.nodeType === 4) {
      const text = child.nodeValue ?? '';
      if (text) children.push({ kind: 'text', text });
    } else if (child.nodeType === 1) {
      children.push(adaptXmlDomElement(child as Element));
    }
  }

  return {
    kind: 'element',
    tag: el.tagName,
    localName: el.localName || getLocalName(el.tagName),
    attrs,
    children,
  };
}

export function parseXml(xml: string): XmlElement {
  if (typeof DOMParser !== 'undefined') {
    try {
      const doc = new DOMParser().parseFromString(xml, 'application/xml');
      const hasParserError =
        doc.getElementsByTagName('parsererror').length > 0 ||
        !doc.documentElement;
      if (!hasParserError) {
        return {
          kind: 'element',
          tag: 'root',
          localName: 'root',
          attrs: {},
          children: [adaptXmlDomElement(doc.documentElement)],
        };
      }
    } catch {
      // Fall back to pure-TS XML parser
    }
  }
  return parseXmlFallback(xml);
}

export function getXmlAttr(el: XmlElement, ...names: string[]): string | undefined {
  for (const name of names) {
    if (el.attrs[name] !== undefined) return el.attrs[name];
  }
  const targetLocals = new Set(names.map((n) => getLocalName(n).toLowerCase()));
  for (const [k, v] of Object.entries(el.attrs)) {
    if (targetLocals.has(getLocalName(k).toLowerCase())) {
      return v;
    }
  }
  return undefined;
}

export function childElements(el: XmlElement, localName?: string): XmlElement[] {
  const out: XmlElement[] = [];
  for (const child of el.children) {
    if (child.kind === 'element') {
      if (!localName || child.localName === localName) {
        out.push(child);
      }
    }
  }
  return out;
}

export function findFirstDescendant(
  el: XmlElement,
  localName: string,
): XmlElement | undefined {
  for (const child of el.children) {
    if (child.kind === 'element') {
      if (child.localName === localName) return child;
      const found = findFirstDescendant(child, localName);
      if (found) return found;
    }
  }
  return undefined;
}

export function collectDescendants(
  el: XmlElement,
  localName: string,
  stopAt?: Set<string>,
): XmlElement[] {
  const result: XmlElement[] = [];
  for (const child of el.children) {
    if (child.kind !== 'element') continue;
    if (child.localName === localName) {
      result.push(child);
      continue;
    }
    if (stopAt?.has(child.localName)) continue;
    result.push(...collectDescendants(child, localName, stopAt));
  }
  return result;
}

export function collectRawText(el: XmlElement): string {
  let out = '';
  for (const child of el.children) {
    if (child.kind === 'text') {
      out += child.text;
    } else {
      out += collectRawText(child);
    }
  }
  return out;
}

function clampHeadingLevel(level: number): HeadingBlock['level'] {
  return Math.max(1, Math.min(6, level)) as HeadingBlock['level'];
}

function inferHeadingLevelFromName(name: string): HeadingBlock['level'] | undefined {
  const trimmed = name.trim();
  if (!trimmed) return undefined;
  const lower = trimmed.toLowerCase();
  if (lower === 'title') return 1;
  if (lower === 'subtitle') return 2;

  const match = /^(?:heading|제목|개요|h)\s*([1-6])$/i.exec(trimmed);
  if (match) {
    return clampHeadingLevel(Number.parseInt(match[1], 10));
  }
  return undefined;
}

interface DocxStyleInfo {
  headingLevel?: HeadingBlock['level'];
}

function parseDocxStyles(stylesXml: string): Map<string, DocxStyleInfo> {
  const map = new Map<string, DocxStyleInfo>();
  const root = parseXml(stylesXml);
  const styles = collectDescendants(root, 'style');
  for (const st of styles) {
    const styleId = getXmlAttr(st, 'w:styleId', 'styleId');
    if (!styleId) continue;

    const nameEl = findFirstDescendant(st, 'name');
    const styleName = nameEl ? getXmlAttr(nameEl, 'w:val', 'val') : undefined;
    let headingLevel =
      (styleName ? inferHeadingLevelFromName(styleName) : undefined) ??
      inferHeadingLevelFromName(styleId);

    if (!headingLevel) {
      const pPr = findFirstDescendant(st, 'pPr');
      const outlineEl = pPr ? findFirstDescendant(pPr, 'outlineLvl') : undefined;
      const lvlStr = outlineEl ? getXmlAttr(outlineEl, 'w:val', 'val') : undefined;
      if (lvlStr !== undefined) {
        const lvl = Number.parseInt(lvlStr, 10);
        if (Number.isFinite(lvl) && lvl >= 0 && lvl <= 5) {
          headingLevel = clampHeadingLevel(lvl + 1);
        }
      }
    }

    if (headingLevel) {
      map.set(styleId, { headingLevel });
    }
  }
  return map;
}

const DOCX_SKIP_INLINE = new Set([
  'del',
  'delText',
  'moveFrom',
  'pPr',
  'rPr',
  'instrText',
  'fldChar',
  'Fallback',
  'commentReference',
  'footnoteReference',
  'endnoteReference',
]);

function extractDocxInlineText(node: XmlNode): string {
  if (node.kind === 'text') return '';
  if (DOCX_SKIP_INLINE.has(node.localName)) return '';

  if (node.localName === 't') {
    return collectRawText(node);
  }
  if (node.localName === 'tab') return '\t';
  if (node.localName === 'br' || node.localName === 'cr') return '\n';
  if (node.localName === 'noBreakHyphen') return '-';
  if (node.localName === 'tbl') return '';

  let buf = '';
  for (const child of node.children) {
    buf += extractDocxInlineText(child);
  }
  return buf;
}

function getDocxParagraphHeadingLevel(
  pEl: XmlElement,
  stylesMap: Map<string, DocxStyleInfo>,
): HeadingBlock['level'] | undefined {
  const pPr = childElements(pEl, 'pPr')[0];
  if (!pPr) return undefined;

  const pStyle = childElements(pPr, 'pStyle')[0];
  const styleVal = pStyle ? getXmlAttr(pStyle, 'w:val', 'val') : undefined;
  if (styleVal) {
    const direct = inferHeadingLevelFromName(styleVal);
    if (direct) return direct;
    const mapped = stylesMap.get(styleVal);
    if (mapped?.headingLevel) return mapped.headingLevel;
  }

  const outlineEl = childElements(pPr, 'outlineLvl')[0];
  const outlineStr = outlineEl ? getXmlAttr(outlineEl, 'w:val', 'val') : undefined;
  if (outlineStr !== undefined) {
    const lvl = Number.parseInt(outlineStr, 10);
    if (Number.isFinite(lvl) && lvl >= 0 && lvl <= 5) {
      return clampHeadingLevel(lvl + 1);
    }
  }

  return undefined;
}

function parseDocxTable(tblEl: XmlElement): TableBlock | undefined {
  const trList = childElements(tblEl, 'tr');
  if (trList.length === 0) return undefined;

  const rows: TableCell[][] = [];
  const activeVMerge = new Map<number, TableCell>();
  let firstRowIsHeader = false;

  for (let r = 0; r < trList.length; r++) {
    const tr = trList[r];
    const trPr = childElements(tr, 'trPr')[0];
    const isHeaderRow = Boolean(trPr && childElements(trPr, 'tblHeader').length > 0);
    if (r === 0 && isHeaderRow) firstRowIsHeader = true;

    const rowCells: TableCell[] = [];
    let col = 0;

    for (const tc of childElements(tr, 'tc')) {
      const tcPr = childElements(tc, 'tcPr')[0];
      const gridSpanEl = tcPr ? childElements(tcPr, 'gridSpan')[0] : undefined;
      const spanRaw = gridSpanEl ? getXmlAttr(gridSpanEl, 'w:val', 'val') : undefined;
      const colspan = Math.max(1, Number.parseInt(spanRaw ?? '1', 10) || 1);

      const vMergeEl = tcPr ? childElements(tcPr, 'vMerge')[0] : undefined;
      const vMergeVal = vMergeEl ? getXmlAttr(vMergeEl, 'w:val', 'val') : undefined;
      const isVMergeContinue = Boolean(vMergeEl && vMergeVal !== 'restart');
      const isVMergeRestart = Boolean(vMergeEl && vMergeVal === 'restart');

      // Extract paragraphs inside cell
      const paraTexts: string[] = [];
      for (const child of tc.children) {
        if (child.kind !== 'element') continue;
        if (child.localName === 'p') {
          const text = extractDocxInlineText(child).trim();
          if (text) paraTexts.push(text);
        } else if (child.localName === 'tbl') {
          const nested = parseDocxTable(child);
          if (nested) {
            for (const nr of nested.rows) {
              paraTexts.push(nr.map((c) => c.text).join(' | '));
            }
          }
        }
      }
      const cellText = paraTexts.join('\n').trim();

      if (isVMergeContinue) {
        const prevCell = activeVMerge.get(col);
        if (prevCell) {
          prevCell.rowspan = (prevCell.rowspan ?? 1) + 1;
          if (cellText) {
            prevCell.text = prevCell.text ? `${prevCell.text}\n${cellText}` : cellText;
          }
          col += colspan;
          continue;
        }
      }

      const cell: TableCell = {
        text: cellText,
      };
      if (colspan > 1) cell.colspan = colspan;
      if (isHeaderRow) cell.isHeader = true;
      rowCells.push(cell);

      for (let dc = 0; dc < colspan; dc++) {
        if (isVMergeRestart) {
          activeVMerge.set(col + dc, cell);
        } else {
          activeVMerge.delete(col + dc);
        }
      }

      col += colspan;
    }

    if (rowCells.length > 0) {
      rows.push(rowCells);
    }
  }

  if (rows.length === 0) return undefined;
  return {
    type: 'table',
    hasHeader: firstRowIsHeader || (rows.length >= 2 ? true : undefined),
    rows,
  };
}

function collectDocxBodyBlocks(
  container: XmlElement,
  stylesMap: Map<string, DocxStyleInfo>,
  blocks: DocBlock[],
): void {
  for (const child of container.children) {
    if (child.kind !== 'element') continue;
    const ln = child.localName;

    if (ln === 'del' || ln === 'moveFrom' || ln === 'sectPr' || ln === 'Fallback') {
      continue;
    }

    if (ln === 'p') {
      const headingLevel = getDocxParagraphHeadingLevel(child, stylesMap);
      const text = extractDocxInlineText(child).replace(/\r\n/g, '\n').trim();
      if (text) {
        if (headingLevel) {
          blocks.push({ type: 'heading', level: headingLevel, text });
        } else {
          const pPr = childElements(child, 'pPr')[0];
          const isListItem = Boolean(pPr && childElements(pPr, 'numPr').length > 0);
          if (isListItem) {
            const lastBlock = blocks[blocks.length - 1];
            if (lastBlock && lastBlock.type === 'list' && !lastBlock.ordered) {
              lastBlock.items.push(text);
            } else {
              blocks.push({ type: 'list', ordered: false, items: [text] });
            }
          } else {
            blocks.push({ type: 'paragraph', text } satisfies ParagraphBlock);
          }
        }
      }
      // Also extract any tables embedded inside paragraph runs/drawings if present
      for (const tbl of collectDescendants(child, 'tbl', new Set(['tbl']))) {
        const tableBlock = parseDocxTable(tbl);
        if (tableBlock) blocks.push(tableBlock);
      }
      continue;
    }

    if (ln === 'tbl') {
      const tableBlock = parseDocxTable(child);
      if (tableBlock) blocks.push(tableBlock);
      continue;
    }

    if (ln === 'sdt') {
      const content = childElements(child, 'sdtContent')[0];
      if (content) collectDocxBodyBlocks(content, stylesMap, blocks);
      continue;
    }

    if (ln === 'ins' || ln === 'moveTo' || ln === 'AlternateContent' || ln === 'Choice') {
      collectDocxBodyBlocks(child, stylesMap, blocks);
    }
  }
}

export function extractCorePropsMeta(coreXml: string): {
  title?: string;
  author?: string;
} {
  const root = parseXml(coreXml);
  const titleEl = findFirstDescendant(root, 'title');
  const creatorEl = findFirstDescendant(root, 'creator');
  const title = titleEl ? collectRawText(titleEl).trim() : undefined;
  const author = creatorEl ? collectRawText(creatorEl).trim() : undefined;
  return {
    title: title || undefined,
    author: author || undefined,
  };
}

function summarizeBlocksText(blocks: DocBlock[]): string {
  const parts: string[] = [];
  for (const b of blocks) {
    if (b.type === 'heading' || b.type === 'paragraph' || b.type === 'code') {
      parts.push(b.text);
    } else if (b.type === 'list') {
      parts.push(b.items.join('\n'));
    } else if (b.type === 'table') {
      parts.push(b.rows.map((r) => r.map((c) => c.text).join('\t')).join('\n'));
    } else if (b.type === 'section') {
      if (b.title) parts.push(b.title);
      parts.push(summarizeBlocksText(b.blocks));
    }
  }
  return parts.filter(Boolean).join('\n\n');
}

/**
 * Parses a DOCX archive into DocIR, extracting accepted track changes,
 * headings, lists, and tables with gridSpan/vMerge support.
 */
export async function parseDocx(filename: string, buf: ArrayBuffer): Promise<DocIR> {
  const zip = await loadZip(buf);
  const docEntry = findZipEntry(zip, 'word/document.xml');
  if (!docEntry) {
    throw new Error('Invalid DOCX: missing word/document.xml');
  }

  const docXml = await docEntry.async('string');
  const stylesEntry = findZipEntry(zip, 'word/styles.xml');
  const stylesMap = stylesEntry
    ? parseDocxStyles(await stylesEntry.async('string'))
    : new Map<string, DocxStyleInfo>();

  const coreEntry = findZipEntry(zip, 'docProps/core.xml');
  const coreMeta = coreEntry
    ? extractCorePropsMeta(await coreEntry.async('string'))
    : {};

  const root = parseXml(docXml);
  const body = findFirstDescendant(root, 'body') ?? root;
  const blocks: DocBlock[] = [];
  collectDocxBodyBlocks(body, stylesMap, blocks);

  const meta: DocMeta = {
    fileName: filename,
    fileType: 'docx',
  };
  if (coreMeta.title) meta.title = coreMeta.title;
  if (coreMeta.author) meta.author = coreMeta.author;

  return {
    meta,
    rawText: summarizeBlocksText(blocks) || undefined,
    blocks,
  };
}

/**
 * Converts legacy .xls workbook bytes to modern .xlsx bytes in-browser using SheetJS.
 */
export async function convertXlsToXlsxBrowser(
  buf: ArrayBuffer,
): Promise<{ bytes: Uint8Array; sheetCount: number }> {
  const xlsxMod = await import('xlsx');
  const XLSX =
    (xlsxMod as unknown as { default?: typeof xlsxMod }).default ?? xlsxMod;
  const wb = XLSX.read(new Uint8Array(buf), { type: 'array', cellStyles: true });
  const out = XLSX.write(wb, { bookType: 'xlsx', type: 'array' }) as ArrayBuffer | Uint8Array;
  const bytes = out instanceof Uint8Array ? out : new Uint8Array(out);
  return { bytes, sheetCount: wb.SheetNames.length };
}

/**
 * Parses XLSX/XLSM/XLS/ODS workbooks via SheetJS, returning evaluated values
 * and omitting hidden sheets, rows, and columns when includeHiddenSheets is false.
 */
export async function parseSpreadsheet(
  filename: string,
  buf: ArrayBuffer,
  opts: ConvertOptions,
): Promise<DocIR> {
  const xlsxMod = await import('xlsx');
  const XLSX =
    (xlsxMod as unknown as { default?: typeof xlsxMod }).default ?? xlsxMod;

  const wb = XLSX.read(new Uint8Array(buf), { type: 'array', cellStyles: true });
  const blocks: DocBlock[] = [];

  for (let sheetIdx = 0; sheetIdx < wb.SheetNames.length; sheetIdx++) {
    const sheetName = wb.SheetNames[sheetIdx];
    const ws = wb.Sheets[sheetName];
    if (!ws || !ws['!ref']) continue;

    const wbSheetProp =
      wb.Workbook?.Sheets?.find((s) => s.name === sheetName) ??
      wb.Workbook?.Sheets?.[sheetIdx];
    const isHiddenSheet = (wbSheetProp?.Hidden ?? 0) !== 0;
    if (isHiddenSheet && !opts.includeHiddenSheets) {
      continue;
    }

    const range = XLSX.utils.decode_range(ws['!ref']);
    const rowInfos = ws['!rows'] ?? [];
    const colInfos = ws['!cols'] ?? [];

    const keptRows: number[] = [];
    for (let r = range.s.r; r <= range.e.r; r++) {
      if (!opts.includeHiddenSheets && rowInfos[r]?.hidden) continue;
      keptRows.push(r);
    }

    const keptCols: number[] = [];
    for (let c = range.s.c; c <= range.e.c; c++) {
      if (!opts.includeHiddenSheets && colInfos[c]?.hidden) continue;
      keptCols.push(c);
    }

    if (keptRows.length === 0 || keptCols.length === 0) continue;

    const keptRowSet = new Set(keptRows);
    const keptColSet = new Set(keptCols);

    const mergeStarts = new Map<string, { rowspan: number; colspan: number }>();
    const mergeShadows = new Set<string>();

    for (const m of ws['!merges'] ?? []) {
      if (!keptRowSet.has(m.s.r) || !keptColSet.has(m.s.c)) continue;
      let rs = 0;
      for (let r = m.s.r; r <= m.e.r; r++) {
        if (keptRowSet.has(r)) rs++;
      }
      let cs = 0;
      for (let c = m.s.c; c <= m.e.c; c++) {
        if (keptColSet.has(c)) cs++;
      }
      if (rs > 1 || cs > 1) {
        mergeStarts.set(`${m.s.r}:${m.s.c}`, { rowspan: rs, colspan: cs });
        for (let r = m.s.r; r <= m.e.r; r++) {
          for (let c = m.s.c; c <= m.e.c; c++) {
            if (r !== m.s.r || c !== m.s.c) {
              mergeShadows.add(`${r}:${c}`);
            }
          }
        }
      }
    }

    const rows: TableCell[][] = [];
    for (let ri = 0; ri < keptRows.length; ri++) {
      const r = keptRows[ri];
      const rowCells: TableCell[] = [];
      let rowHasContent = false;

      for (const c of keptCols) {
        const key = `${r}:${c}`;
        if (mergeShadows.has(key)) continue;

        const addr = XLSX.utils.encode_cell({ r, c });
        const cellObj = ws[addr] as
          | { w?: string; v?: string | number | boolean | Date }
          | undefined;

        let text = '';
        if (cellObj) {
          if (cellObj.w !== undefined && cellObj.w !== null) {
            text = String(cellObj.w);
          } else if (cellObj.v !== undefined && cellObj.v !== null) {
            text =
              cellObj.v instanceof Date
                ? cellObj.v.toISOString().slice(0, 10)
                : String(cellObj.v);
          }
        }
        if (text.trim().length > 0) rowHasContent = true;

        const cell: TableCell = { text };
        if (ri === 0) cell.isHeader = true;
        const mergeInfo = mergeStarts.get(key);
        if (mergeInfo) {
          if (mergeInfo.rowspan > 1) cell.rowspan = mergeInfo.rowspan;
          if (mergeInfo.colspan > 1) cell.colspan = mergeInfo.colspan;
        }
        rowCells.push(cell);
      }

      if (
        opts.removeEmptyRows &&
        mergeStarts.size === 0 &&
        !rowHasContent
      ) {
        continue;
      }
      if (rowCells.length > 0) {
        rows.push(rowCells);
      }
    }

    if (rows.length > 0) {
      blocks.push({
        type: 'table',
        sheetName,
        isHidden: isHiddenSheet || undefined,
        hasHeader: rows.length >= 2 ? true : undefined,
        rows,
      });
    }
  }

  const dotIdx = filename.lastIndexOf('.');
  const fileType = dotIdx >= 0 ? filename.slice(dotIdx + 1).toLowerCase() : 'xlsx';
  const meta: DocMeta = {
    fileName: filename,
    fileType,
    sheetCount: wb.SheetNames.length,
  };
  if (wb.Props?.Title) meta.title = wb.Props.Title;
  if (wb.Props?.Author) meta.author = wb.Props.Author;

  return {
    meta,
    rawText: summarizeBlocksText(blocks) || undefined,
    blocks,
  };
}

function parseRelsMap(relsXml: string): Map<string, { type: string; target: string }> {
  const map = new Map<string, { type: string; target: string }>();
  const root = parseXml(relsXml);
  for (const rel of collectDescendants(root, 'Relationship')) {
    const id = getXmlAttr(rel, 'Id');
    const type = getXmlAttr(rel, 'Type') ?? '';
    const target = getXmlAttr(rel, 'Target') ?? '';
    if (id && target) {
      map.set(id, { type, target });
    }
  }
  return map;
}

function extractDrawingParagraphText(pEl: XmlElement): string {
  let out = '';
  for (const child of pEl.children) {
    if (child.kind !== 'element') continue;
    if (child.localName === 'r' || child.localName === 'fld') {
      const tEl = childElements(child, 't')[0];
      if (tEl) out += collectRawText(tEl);
    } else if (child.localName === 'br') {
      out += '\n';
    } else if (child.localName === 'tab') {
      out += '\t';
    }
  }
  return out.trim();
}

function parsePptxTable(tblEl: XmlElement): TableBlock | undefined {
  const trList = childElements(tblEl, 'tr');
  if (trList.length === 0) return undefined;

  const rows: TableCell[][] = [];
  for (let r = 0; r < trList.length; r++) {
    const rowCells: TableCell[] = [];
    for (const tc of childElements(trList[r], 'tc')) {
      const isHMerge = getXmlAttr(tc, 'hMerge') === '1' || getXmlAttr(tc, 'hMerge') === 'true';
      const isVMerge = getXmlAttr(tc, 'vMerge') === '1' || getXmlAttr(tc, 'vMerge') === 'true';
      if (isHMerge || isVMerge) continue;

      const gridSpan = Math.max(
        1,
        Number.parseInt(getXmlAttr(tc, 'gridSpan') ?? '1', 10) || 1,
      );
      const rowSpan = Math.max(
        1,
        Number.parseInt(getXmlAttr(tc, 'rowSpan') ?? '1', 10) || 1,
      );

      const txBody = childElements(tc, 'txBody')[0];
      const paraTexts = txBody
        ? childElements(txBody, 'p')
            .map(extractDrawingParagraphText)
            .filter(Boolean)
        : [];
      const cell: TableCell = {
        text: paraTexts.join('\n'),
        isHeader: r === 0 ? true : undefined,
      };
      if (gridSpan > 1) cell.colspan = gridSpan;
      if (rowSpan > 1) cell.rowspan = rowSpan;
      rowCells.push(cell);
    }
    if (rowCells.length > 0) rows.push(rowCells);
  }

  if (rows.length === 0) return undefined;
  return {
    type: 'table',
    hasHeader: rows.length >= 2 ? true : undefined,
    rows,
  };
}

function collectPptxShapeTreeBlocks(
  spTree: XmlElement,
  blocks: DocBlock[],
  state: { slideTitle?: string },
): void {
  for (const child of spTree.children) {
    if (child.kind !== 'element') continue;
    const ln = child.localName;

    if (ln === 'grpSp') {
      collectPptxShapeTreeBlocks(child, blocks, state);
      continue;
    }

    if (ln === 'sp') {
      const nvSpPr = childElements(child, 'nvSpPr')[0];
      const nvPr = nvSpPr ? childElements(nvSpPr, 'nvPr')[0] : undefined;
      const ph = nvPr ? childElements(nvPr, 'ph')[0] : undefined;
      const phType = (ph ? getXmlAttr(ph, 'type') : undefined)?.toLowerCase();

      if (phType === 'sldnum' || phType === 'hdr' || phType === 'ftr' || phType === 'dt') {
        continue;
      }

      const txBody = childElements(child, 'txBody')[0];
      if (!txBody) continue;
      const paras = childElements(txBody, 'p')
        .map(extractDrawingParagraphText)
        .filter(Boolean);
      if (paras.length === 0) continue;

      if ((phType === 'title' || phType === 'ctrtitle') && !state.slideTitle) {
        state.slideTitle = paras.join(' ');
      } else {
        for (const p of paras) {
          blocks.push({ type: 'paragraph', text: p });
        }
      }
      continue;
    }

    if (ln === 'graphicFrame') {
      for (const tbl of collectDescendants(child, 'tbl')) {
        const tableBlock = parsePptxTable(tbl);
        if (tableBlock) blocks.push(tableBlock);
      }
    }
  }
}

function extractPptxNotesText(notesXml: string): string {
  const root = parseXml(notesXml);
  const spTree = findFirstDescendant(root, 'spTree') ?? root;
  const noteLines: string[] = [];

  for (const sp of collectDescendants(spTree, 'sp')) {
    const nvSpPr = childElements(sp, 'nvSpPr')[0];
    const nvPr = nvSpPr ? childElements(nvSpPr, 'nvPr')[0] : undefined;
    const ph = nvPr ? childElements(nvPr, 'ph')[0] : undefined;
    const phType = (ph ? getXmlAttr(ph, 'type') : undefined)?.toLowerCase();

    if (
      phType === 'sldnum' ||
      phType === 'hdr' ||
      phType === 'ftr' ||
      phType === 'dt' ||
      phType === 'sldimg'
    ) {
      continue;
    }

    const txBody = childElements(sp, 'txBody')[0];
    if (!txBody) continue;
    for (const p of childElements(txBody, 'p')) {
      const text = extractDrawingParagraphText(p);
      if (text) noteLines.push(text);
    }
  }

  return noteLines.join('\n').trim();
}

function getOrderedSlidePaths(zip: JSZipInstance, presXml?: string, relsXml?: string): string[] {
  if (presXml && relsXml) {
    const rels = parseRelsMap(relsXml);
    const root = parseXml(presXml);
    const sldIds = collectDescendants(root, 'sldId');
    const paths: string[] = [];
    for (const sldId of sldIds) {
      const rId =
        sldId.attrs['r:id'] ??
        Object.entries(sldId.attrs).find(([k]) => k.endsWith(':id'))?.[1] ??
        sldId.attrs['id'];
      if (!rId) continue;
      const rel = rels.get(rId);
      if (!rel) continue;
      const resolved = resolveZipPath('ppt/presentation.xml', rel.target);
      if (findZipEntry(zip, resolved)) {
        paths.push(resolved);
      }
    }
    if (paths.length > 0) return paths;
  }

  return Object.keys(zip.files)
    .filter((name) => !zip.files[name].dir && /^ppt\/slides\/slide\d+\.xml$/i.test(name))
    .sort((a, b) => {
      const na = Number.parseInt(/slide(\d+)\.xml$/i.exec(a)?.[1] ?? '0', 10);
      const nb = Number.parseInt(/slide(\d+)\.xml$/i.exec(b)?.[1] ?? '0', 10);
      return na - nb;
    });
}

/**
 * Parses a PPTX archive into DocIR, extracting slide text, tables,
 * and optional speaker notes from notesSlides.
 */
export async function parsePptx(
  filename: string,
  buf: ArrayBuffer,
  opts: ConvertOptions,
): Promise<DocIR> {
  const zip = await loadZip(buf);
  const presEntry = findZipEntry(zip, 'ppt/presentation.xml');
  const presRelsEntry = findZipEntry(zip, 'ppt/_rels/presentation.xml.rels');

  const slidePaths = getOrderedSlidePaths(
    zip,
    presEntry ? await presEntry.async('string') : undefined,
    presRelsEntry ? await presRelsEntry.async('string') : undefined,
  );

  if (slidePaths.length === 0) {
    throw new Error('Invalid PPTX: no slides found');
  }

  const coreEntry = findZipEntry(zip, 'docProps/core.xml');
  const coreMeta = coreEntry
    ? extractCorePropsMeta(await coreEntry.async('string'))
    : {};

  const blocks: DocBlock[] = [];

  for (let i = 0; i < slidePaths.length; i++) {
    const slidePath = slidePaths[i];
    const slideEntry = findZipEntry(zip, slidePath);
    if (!slideEntry) continue;

    const slideXml = await slideEntry.async('string');
    const root = parseXml(slideXml);
    const sldEl = findFirstDescendant(root, 'sld');
    const isSlideHidden = sldEl ? getXmlAttr(sldEl, 'show') === '0' : false;
    if (isSlideHidden && !opts.includeHiddenSheets) {
      continue;
    }

    const slideBlocks: DocBlock[] = [];
    const state: { slideTitle?: string } = {};
    const spTree = findFirstDescendant(root, 'spTree');
    if (spTree) {
      collectPptxShapeTreeBlocks(spTree, slideBlocks, state);
    }

    if (opts.includeSpeakerNotes) {
      const slideFileName = slidePath.split('/').pop() ?? '';
      const slideDir = slidePath.includes('/')
        ? slidePath.slice(0, slidePath.lastIndexOf('/') + 1)
        : '';
      const relsPath = `${slideDir}_rels/${slideFileName}.rels`;
      const relsEntry = findZipEntry(zip, relsPath);

      let notesPath: string | undefined;
      if (relsEntry) {
        const rels = parseRelsMap(await relsEntry.async('string'));
        for (const rel of rels.values()) {
          if (rel.type.toLowerCase().endsWith('/notesslide')) {
            notesPath = resolveZipPath(slidePath, rel.target);
            break;
          }
        }
      }
      if (!notesPath) {
        const numMatch = /slide(\d+)\.xml$/i.exec(slideFileName);
        if (numMatch) {
          notesPath = `ppt/notesSlides/notesSlide${numMatch[1]}.xml`;
        }
      }

      if (notesPath) {
        const notesEntry = findZipEntry(zip, notesPath);
        if (notesEntry) {
          const notesText = extractPptxNotesText(await notesEntry.async('string'));
          if (notesText) {
            slideBlocks.push({
              type: 'paragraph',
              text: `> [Note] ${notesText.replace(/\n/g, '\n> ')}`,
              isSpeakerNote: true,
            });
          }
        }
      }
    }

    if (state.slideTitle || slideBlocks.length > 0) {
      const sectionTitle = state.slideTitle
        ? `Slide ${i + 1}: ${state.slideTitle}`
        : `Slide ${i + 1}`;
      blocks.push({
        type: 'section',
        title: sectionTitle,
        isHidden: isSlideHidden || undefined,
        blocks: slideBlocks,
      });
    }
  }

  const meta: DocMeta = {
    fileName: filename,
    fileType: 'pptx',
    slideCount: slidePaths.length,
  };
  if (coreMeta.title) meta.title = coreMeta.title;
  if (coreMeta.author) meta.author = coreMeta.author;

  return {
    meta,
    rawText: summarizeBlocksText(blocks) || undefined,
    blocks,
  };
}
