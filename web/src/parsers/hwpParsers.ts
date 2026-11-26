import type {
  DocBlock,
  DocIR,
  DocMeta,
  HeadingBlock,
  ParagraphBlock,
  TableBlock,
  TableCell,
} from '../core/ir';
import {
  childElements,
  collectDescendants,
  collectRawText,
  findFirstDescendant,
  findZipEntry,
  getXmlAttr,
  loadZip,
  parseXml,
  resolveZipPath,
  type XmlElement,
  type XmlNode,
} from './officeParsers';

const HWPX_SKIP_INLINE = new Set([
  'tbl',
  'secPr',
  'header',
  'footer',
  'linesegarray',
  'ctrl',
  'equation',
]);

function extractHwpxInlineText(node: XmlNode): string {
  if (node.kind === 'text') return '';
  const ln = node.localName;
  if (HWPX_SKIP_INLINE.has(ln)) return '';
  if (ln === 't') return collectRawText(node);
  if (ln === 'tab') return '\t';
  if (ln === 'lineBreak') return '\n';
  if (ln === 'fwSpace' || ln === 'nbSpace') return ' ';

  let out = '';
  for (const child of node.children) {
    out += extractHwpxInlineText(child);
  }
  return out;
}

function parseHwpxTable(tblEl: XmlElement): TableBlock | undefined {
  const trList = childElements(tblEl, 'tr');
  if (trList.length === 0) return undefined;

  const rows: TableCell[][] = [];
  for (let r = 0; r < trList.length; r++) {
    const rowCells: TableCell[] = [];
    for (const tc of childElements(trList[r], 'tc')) {
      const cellSpanEl = childElements(tc, 'cellSpan')[0];
      const colSpanRaw =
        (cellSpanEl ? getXmlAttr(cellSpanEl, 'colSpan', 'colspan') : undefined) ??
        getXmlAttr(tc, 'colSpan', 'colspan');
      const rowSpanRaw =
        (cellSpanEl ? getXmlAttr(cellSpanEl, 'rowSpan', 'rowspan') : undefined) ??
        getXmlAttr(tc, 'rowSpan', 'rowspan');

      const colspan = Math.max(1, Number.parseInt(colSpanRaw ?? '1', 10) || 1);
      const rowspan = Math.max(1, Number.parseInt(rowSpanRaw ?? '1', 10) || 1);

      const subList = childElements(tc, 'subList')[0] ?? tc;
      const paraTexts = childElements(subList, 'p')
        .map((p) => extractHwpxInlineText(p).trim())
        .filter(Boolean);

      const cell: TableCell = {
        text: paraTexts.join('\n').trim(),
        isHeader: r === 0 ? true : undefined,
      };
      if (colspan > 1) cell.colspan = colspan;
      if (rowspan > 1) cell.rowspan = rowspan;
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

function parseHwpxHeadingStyles(headerXml: string): Map<string, HeadingBlock['level']> {
  const map = new Map<string, HeadingBlock['level']>();
  const root = parseXml(headerXml);
  for (const style of collectDescendants(root, 'style')) {
    const id = getXmlAttr(style, 'id');
    const name = getXmlAttr(style, 'name') ?? getXmlAttr(style, 'engName') ?? '';
    if (!id || !name) continue;
    const match = /^(?:개요|heading|제목|outline)\s*([1-6])$/i.exec(name.trim());
    if (match) {
      map.set(id, Number.parseInt(match[1], 10) as HeadingBlock['level']);
    }
  }
  return map;
}

function collectHwpxSectionBlocks(
  secEl: XmlElement,
  headingStyles: Map<string, HeadingBlock['level']>,
  blocks: DocBlock[],
): void {
  for (const child of secEl.children) {
    if (child.kind !== 'element') continue;

    if (child.localName === 'p') {
      const text = extractHwpxInlineText(child).replace(/\r\n/g, '\n').trim();
      if (text) {
        const styleId = getXmlAttr(child, 'styleIDRef');
        const headingLevel = styleId ? headingStyles.get(styleId) : undefined;
        if (headingLevel) {
          blocks.push({ type: 'heading', level: headingLevel, text });
        } else {
          blocks.push({ type: 'paragraph', text });
        }
      }

      for (const tbl of collectDescendants(child, 'tbl', new Set(['tbl']))) {
        const tableBlock = parseHwpxTable(tbl);
        if (tableBlock) blocks.push(tableBlock);
      }
      continue;
    }

    if (child.localName === 'tbl') {
      const tableBlock = parseHwpxTable(child);
      if (tableBlock) blocks.push(tableBlock);
    }
  }
}

function getOrderedHwpxSectionPaths(
  zip: Awaited<ReturnType<typeof loadZip>>,
  hpfXml?: string,
): string[] {
  if (hpfXml) {
    const root = parseXml(hpfXml);
    const manifest = new Map<string, string>();
    for (const item of collectDescendants(root, 'item')) {
      const id = getXmlAttr(item, 'id');
      const href = getXmlAttr(item, 'href');
      if (id && href) manifest.set(id, href);
    }
    const paths: string[] = [];
    for (const itemref of collectDescendants(root, 'itemref')) {
      const idref = getXmlAttr(itemref, 'idref');
      if (!idref) continue;
      const href = manifest.get(idref);
      if (!href) continue;
      const resolved = resolveZipPath('Contents/content.hpf', href);
      if (/section\d+\.xml$/i.test(resolved) && findZipEntry(zip, resolved)) {
        paths.push(resolved);
      }
    }
    if (paths.length > 0) return paths;
  }

  return Object.keys(zip.files)
    .filter((name) => !zip.files[name].dir && /^contents\/section\d+\.xml$/i.test(name))
    .sort((a, b) => {
      const na = Number.parseInt(/section(\d+)\.xml$/i.exec(a)?.[1] ?? '0', 10);
      const nb = Number.parseInt(/section(\d+)\.xml$/i.exec(b)?.[1] ?? '0', 10);
      return na - nb;
    });
}

/**
 * Parses an HWPX (KS X 6101 / OWPML) ZIP archive into DocIR.
 */
export async function parseHwpx(filename: string, buf: ArrayBuffer): Promise<DocIR> {
  const zip = await loadZip(buf);
  const hpfEntry = findZipEntry(zip, 'Contents/content.hpf');
  const hpfXml = hpfEntry ? await hpfEntry.async('string') : undefined;

  const sectionPaths = getOrderedHwpxSectionPaths(zip, hpfXml);
  if (sectionPaths.length === 0) {
    throw new Error('Invalid HWPX: no Contents/section*.xml found');
  }

  const headerEntry = findZipEntry(zip, 'Contents/header.xml');
  const headingStyles = headerEntry
    ? parseHwpxHeadingStyles(await headerEntry.async('string'))
    : new Map<string, HeadingBlock['level']>();

  let title: string | undefined;
  let author: string | undefined;
  if (hpfXml) {
    const hpfRoot = parseXml(hpfXml);
    const titleEl = findFirstDescendant(hpfRoot, 'title');
    const creatorEl = findFirstDescendant(hpfRoot, 'creator');
    title = titleEl ? collectRawText(titleEl).trim() || undefined : undefined;
    author = creatorEl ? collectRawText(creatorEl).trim() || undefined : undefined;
  }

  const blocks: DocBlock[] = [];
  for (const secPath of sectionPaths) {
    const entry = findZipEntry(zip, secPath);
    if (!entry) continue;
    const secXml = await entry.async('string');
    const root = parseXml(secXml);
    const secEl = findFirstDescendant(root, 'sec') ?? root;
    collectHwpxSectionBlocks(secEl, headingStyles, blocks);
  }

  const meta: DocMeta = {
    fileName: filename,
    fileType: 'hwpx',
  };
  if (title) meta.title = title;
  if (author) meta.author = author;

  const rawText = blocks
    .map((b) =>
      b.type === 'table'
        ? b.rows.map((r) => r.map((c) => c.text).join('\t')).join('\n')
        : 'text' in b
          ? b.text
          : '',
    )
    .filter(Boolean)
    .join('\n\n');

  return {
    meta,
    rawText: rawText || undefined,
    blocks,
  };
}

async function inflateRawDeflate(bytes: Uint8Array): Promise<Uint8Array> {
  if (typeof DecompressionStream === 'undefined') {
    throw new Error('DecompressionStream unavailable');
  }
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const stream = new Blob([copy]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
  const ab = await new Response(stream).arrayBuffer();
  return new Uint8Array(ab);
}

const HWP_CHAR_CONTROLS = new Set([0, 10, 13, 24, 30, 31]);

function decodeHwpParaText(payload: Uint8Array): string {
  const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  const chars: string[] = [];
  const totalUnits = Math.floor(payload.byteLength / 2);

  let i = 0;
  while (i < totalUnits) {
    const code = view.getUint16(i * 2, true);
    if (code < 32) {
      if (code === 10 || code === 13) {
        chars.push('\n');
        i += 1;
      } else if (code === 24) {
        chars.push('-');
        i += 1;
      } else if (code === 30 || code === 31) {
        chars.push(' ');
        i += 1;
      } else if (HWP_CHAR_CONTROLS.has(code)) {
        i += 1;
      } else {
        // Inline/extended HWP5 controls (including tab=9) occupy 8 UTF-16 code units
        if (code === 9) chars.push('\t');
        i += 8;
      }
      continue;
    }
    chars.push(String.fromCharCode(code));
    i += 1;
  }

  return chars.join('').trim();
}

function extractHwp5SectionParagraphs(sectionBytes: Uint8Array): string[] {
  const paragraphs: string[] = [];
  const view = new DataView(
    sectionBytes.buffer,
    sectionBytes.byteOffset,
    sectionBytes.byteLength,
  );
  let offset = 0;

  while (offset + 4 <= sectionBytes.byteLength) {
    const header = view.getUint32(offset, true);
    offset += 4;
    const tagId = header & 0x3ff;
    let size = (header >>> 20) & 0xfff;
    if (size === 0xfff) {
      if (offset + 4 > sectionBytes.byteLength) break;
      size = view.getUint32(offset, true);
      offset += 4;
    }
    if (offset + size > sectionBytes.byteLength) break;

    if (tagId === 67) {
      const text = decodeHwpParaText(sectionBytes.subarray(offset, offset + size));
      if (text) {
        for (const line of text.split('\n')) {
          const clean = line.trim();
          if (clean) paragraphs.push(clean);
        }
      }
    }
    offset += size;
  }

  return paragraphs;
}

function decodeUtf16Le(bytes: Uint8Array): string {
  return new TextDecoder('utf-16le').decode(bytes).replace(/\u0000/g, '').trim();
}

/**
 * Best-effort browser parser for HWP v5 binary OLE2 files.
 * Always recommends local engine (`recommendLocal: true`) for full table/layout fidelity.
 */
export async function parseHwpV5(
  filename: string,
  buf: ArrayBuffer,
): Promise<{ ir: DocIR; recommendLocal: boolean }> {
  const head = new Uint8Array(buf, 0, Math.min(4, buf.byteLength));
  // Handle misnamed HWPX (ZIP signature PK\x03\x04)
  if (head[0] === 0x50 && head[1] === 0x4b && head[2] === 0x03 && head[3] === 0x04) {
    const ir = await parseHwpx(filename, buf);
    return { ir, recommendLocal: false };
  }

  const xlsxMod = await import('xlsx');
  const XLSX =
    (xlsxMod as unknown as { default?: typeof xlsxMod }).default ?? xlsxMod;
  const cfb = XLSX.CFB.read(new Uint8Array(buf), { type: 'array' });

  const findStream = (name: string): Uint8Array | undefined => {
    const entry =
      XLSX.CFB.find(cfb, `/${name}`) ?? XLSX.CFB.find(cfb, name);
    if (!entry || !entry.content) return undefined;
    return entry.content instanceof Uint8Array
      ? entry.content
      : new Uint8Array(entry.content as number[]);
  };

  const fileHeader = findStream('FileHeader');
  let isCompressed = true;
  let isEncrypted = false;
  if (fileHeader && fileHeader.byteLength >= 40) {
    const sig = new TextDecoder('ascii').decode(fileHeader.subarray(0, 17));
    if (sig.startsWith('HWP Document File')) {
      const flags = new DataView(
        fileHeader.buffer,
        fileHeader.byteOffset,
        fileHeader.byteLength,
      ).getUint32(36, true);
      isCompressed = (flags & 0x01) !== 0;
      isEncrypted = (flags & 0x02) !== 0;
    }
  }

  const meta: DocMeta = {
    fileName: filename,
    fileType: 'hwp',
  };

  if (isEncrypted) {
    return {
      ir: { meta, blocks: [] },
      recommendLocal: true,
    };
  }

  const lines: string[] = [];
  const fullPaths: string[] = Array.isArray(cfb.FullPaths) ? cfb.FullPaths : [];
  const sectionPaths = fullPaths
    .filter((p) => /bodytext\/section\d+$/i.test(p))
    .sort((a, b) => {
      const na = Number.parseInt(/section(\d+)$/i.exec(a)?.[1] ?? '0', 10);
      const nb = Number.parseInt(/section(\d+)$/i.exec(b)?.[1] ?? '0', 10);
      return na - nb;
    });

  for (const secPath of sectionPaths) {
    const entry = XLSX.CFB.find(cfb, secPath);
    if (!entry || !entry.content) continue;
    const rawBytes =
      entry.content instanceof Uint8Array
        ? entry.content
        : new Uint8Array(entry.content as number[]);
    try {
      const sectionData = isCompressed
        ? await inflateRawDeflate(rawBytes)
        : rawBytes;
      lines.push(...extractHwp5SectionParagraphs(sectionData));
    } catch {
      // Fall back to PrvText below if section decompression fails
    }
  }

  if (lines.length === 0) {
    const prvBytes = findStream('PrvText');
    if (prvBytes && prvBytes.byteLength > 0) {
      const prvText = decodeUtf16Le(prvBytes);
      for (const line of prvText.split(/\r?\n/)) {
        const clean = line.trim();
        if (clean) lines.push(clean);
      }
    }
  }

  const blocks: ParagraphBlock[] = lines.map((text) => ({
    type: 'paragraph',
    text,
  }));

  return {
    ir: {
      meta,
      rawText: lines.join('\n') || undefined,
      blocks,
    },
    recommendLocal: true,
  };
}
