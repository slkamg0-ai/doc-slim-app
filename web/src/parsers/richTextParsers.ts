import type { DocBlock, DocIR, DocMeta, ParagraphBlock } from '../core/ir';
import { decodeHtmlEntities, parseHtmlToDoc } from './textParsers';

interface MimeAttachment {
  filename: string;
  sizeBytes: number;
}

interface ParsedMimePart {
  blocks: DocBlock[];
  attachments: MimeAttachment[];
  rawTextParts: string[];
  hasRichHtml: boolean;
}

function normalizeCharsetName(charset?: string): string {
  if (!charset) return 'utf-8';
  const c = charset.trim().toLowerCase().replace(/^["']|["']$/g, '');
  if (
    c === 'ks_c_5601-1987' ||
    c === 'ksc5601' ||
    c === 'cp949' ||
    c === 'ms949' ||
    c === 'x-windows-949' ||
    c === 'euc-kr'
  ) {
    return 'euc-kr';
  }
  if (c === 'utf8') return 'utf-8';
  if (c === 'ascii' || c === 'us-ascii') return 'utf-8';
  return c;
}

function decodeBytesWithCharset(bytes: Uint8Array, charset?: string): string {
  const target = normalizeCharsetName(charset);
  try {
    return new TextDecoder(target).decode(bytes);
  } catch {
    return new TextDecoder('utf-8').decode(bytes);
  }
}

function decodeBase64ToBytes(b64: string): Uint8Array {
  const clean = b64.replace(/\s+/g, '');
  if (!clean) return new Uint8Array(0);
  const padLen = (4 - (clean.length % 4)) % 4;
  const padded = clean + '='.repeat(padLen);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function decodeQuotedPrintableToBytes(qp: string): Uint8Array {
  const unfolded = qp.replace(/=\r?\n/g, '');
  const bytes: number[] = [];
  const encoder = new TextEncoder();

  for (let i = 0; i < unfolded.length; i++) {
    if (
      unfolded[i] === '=' &&
      i + 2 < unfolded.length &&
      /^[0-9a-fA-F]{2}$/.test(unfolded.slice(i + 1, i + 3))
    ) {
      bytes.push(Number.parseInt(unfolded.slice(i + 1, i + 3), 16));
      i += 2;
    } else {
      const code = unfolded.charCodeAt(i);
      if (code < 128) {
        bytes.push(code);
      } else {
        for (const b of encoder.encode(unfolded[i])) {
          bytes.push(b);
        }
      }
    }
  }
  return new Uint8Array(bytes);
}

function decodeMimeWord(input: string): string {
  // Collapse whitespace between adjacent RFC 2047 encoded-words
  const collapsed = input.replace(/\?=\s+=\?/g, '?==?');
  return collapsed.replace(
    /=\?([^?]+)\?([bBqQ])\?([^?]*)\?=/g,
    (full, charset: string, encoding: string, payload: string) => {
      try {
        if (encoding.toUpperCase() === 'B') {
          return decodeBytesWithCharset(decodeBase64ToBytes(payload), charset);
        }
        const qp = payload.replace(/_/g, ' ');
        return decodeBytesWithCharset(decodeQuotedPrintableToBytes(qp), charset);
      } catch {
        return full;
      }
    },
  );
}

function splitHeadersAndBody(raw: string): { headerBlock: string; body: string } {
  const match = /\r?\n\r?\n/.exec(raw);
  if (!match) {
    return { headerBlock: raw, body: '' };
  }
  return {
    headerBlock: raw.slice(0, match.index),
    body: raw.slice(match.index + match[0].length),
  };
}

function parseHeaders(headerBlock: string): Map<string, string> {
  const unfolded = headerBlock.replace(/\r?\n[ \t]+/g, ' ');
  const headers = new Map<string, string>();
  for (const line of unfolded.split(/\r?\n/)) {
    const colon = line.indexOf(':');
    if (colon <= 0) continue;
    const key = line.slice(0, colon).trim().toLowerCase();
    const val = line.slice(colon + 1).trim();
    const existing = headers.get(key);
    headers.set(key, existing ? `${existing}, ${val}` : val);
  }
  return headers;
}

function parseMimeParams(headerVal: string | undefined): {
  main: string;
  params: Record<string, string>;
} {
  if (!headerVal) return { main: '', params: {} };
  const parts = headerVal.split(';');
  const main = parts[0].trim().toLowerCase();
  const params: Record<string, string> = {};

  for (let i = 1; i < parts.length; i++) {
    const part = parts[i].trim();
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    let key = part.slice(0, eq).trim().toLowerCase();
    let val = part.slice(eq + 1).trim();
    if (val.startsWith('"') && val.endsWith('"') && val.length >= 2) {
      val = val.slice(1, -1);
    }
    if (key.endsWith('*')) {
      key = key.slice(0, -1);
      const rfc2231 = /^([^']*)'[^']*'(.*)$/.exec(val);
      if (rfc2231) {
        try {
          val = decodeURIComponent(rfc2231[2]);
        } catch {
          val = rfc2231[2];
        }
      }
    }
    params[key] = decodeMimeWord(val);
  }
  return { main, params };
}

function decodePartBody(
  body: string,
  transferEncoding: string,
  charset?: string,
): { text: string; byteLength: number } {
  const enc = transferEncoding.trim().toLowerCase();
  if (enc === 'base64') {
    const bytes = decodeBase64ToBytes(body);
    return {
      text: decodeBytesWithCharset(bytes, charset),
      byteLength: bytes.length,
    };
  }
  if (enc === 'quoted-printable') {
    const bytes = decodeQuotedPrintableToBytes(body);
    return {
      text: decodeBytesWithCharset(bytes, charset),
      byteLength: bytes.length,
    };
  }
  const normalizedCharset = normalizeCharsetName(charset);
  if (normalizedCharset === 'euc-kr') {
    // If raw JS string has single-byte codes, attempt byte decode only if non-ASCII < 256
    const rawBytes = new Uint8Array(body.length);
    let allLatin1 = true;
    for (let i = 0; i < body.length; i++) {
      const code = body.charCodeAt(i);
      if (code > 255) {
        allLatin1 = false;
        break;
      }
      rawBytes[i] = code;
    }
    if (allLatin1) {
      return {
        text: decodeBytesWithCharset(rawBytes, normalizedCharset),
        byteLength: rawBytes.length,
      };
    }
  }
  return { text: body, byteLength: new TextEncoder().encode(body).length };
}

function estimateAttachmentBytes(body: string, transferEncoding: string): number {
  const enc = transferEncoding.trim().toLowerCase();
  if (enc === 'base64') {
    const clean = body.replace(/\s+/g, '');
    if (!clean) return 0;
    const padding = clean.endsWith('==') ? 2 : clean.endsWith('=') ? 1 : 0;
    return Math.max(0, Math.floor((clean.length * 3) / 4) - padding);
  }
  if (enc === 'quoted-printable') {
    return decodeQuotedPrintableToBytes(body).length;
  }
  return body.length;
}

function splitMultipartBody(body: string, boundary: string): string[] {
  const delimiter = `--${boundary}`;
  const lines = body.split(/\r?\n/);
  const parts: string[] = [];
  let current: string[] | null = null;

  for (const line of lines) {
    if (line === delimiter || line.startsWith(`${delimiter} `)) {
      if (current !== null) parts.push(current.join('\n'));
      current = [];
      continue;
    }
    if (line.startsWith(`${delimiter}--`)) {
      if (current !== null) parts.push(current.join('\n'));
      current = null;
      break;
    }
    if (current !== null) {
      current.push(line);
    }
  }
  if (current !== null && current.length > 0) {
    parts.push(current.join('\n'));
  }
  return parts;
}

function parseMimeEntity(rawEntity: string): ParsedMimePart {
  const { headerBlock, body } = splitHeadersAndBody(rawEntity);
  const headers = parseHeaders(headerBlock);
  const contentType = parseMimeParams(headers.get('content-type'));
  const disposition = parseMimeParams(headers.get('content-disposition'));
  const transferEncoding = headers.get('content-transfer-encoding') ?? '';

  const mimeType = contentType.main || 'text/plain';
  const boundary = contentType.params.boundary;

  if (mimeType.startsWith('multipart/') && boundary) {
    const childRawParts = splitMultipartBody(body, boundary);
    const parsedChildren = childRawParts.map(parseMimeEntity);
    const allAttachments = parsedChildren.flatMap((c) => c.attachments);

    if (mimeType === 'multipart/alternative') {
      const htmlCandidate = parsedChildren.find(
        (c) => c.hasRichHtml && c.blocks.length > 0,
      );
      const plainCandidate = parsedChildren.find(
        (c) => !c.hasRichHtml && c.blocks.length > 0,
      );
      const anyCandidate = parsedChildren.find((c) => c.blocks.length > 0);
      const chosen =
        (htmlCandidate &&
        htmlCandidate.blocks.some(
          (b) => b.type === 'table' || b.type === 'heading' || b.type === 'list',
        )
          ? htmlCandidate
          : plainCandidate ?? htmlCandidate ?? anyCandidate) ?? null;

      return {
        blocks: chosen ? chosen.blocks : [],
        attachments: allAttachments,
        rawTextParts: chosen ? chosen.rawTextParts : [],
        hasRichHtml: chosen ? chosen.hasRichHtml : false,
      };
    }

    return {
      blocks: parsedChildren.flatMap((c) => c.blocks),
      attachments: allAttachments,
      rawTextParts: parsedChildren.flatMap((c) => c.rawTextParts),
      hasRichHtml: parsedChildren.some((c) => c.hasRichHtml),
    };
  }

  const attachmentName =
    disposition.params.filename || contentType.params.name || undefined;
  const isAttachment =
    disposition.main === 'attachment' ||
    (Boolean(attachmentName) &&
      mimeType !== 'text/plain' &&
      mimeType !== 'text/html');

  if (isAttachment) {
    return {
      blocks: [],
      attachments: [
        {
          filename: attachmentName ?? 'attachment.bin',
          sizeBytes: estimateAttachmentBytes(body, transferEncoding),
        },
      ],
      rawTextParts: [],
      hasRichHtml: false,
    };
  }

  if (mimeType === 'text/html') {
    const decoded = decodePartBody(body, transferEncoding, contentType.params.charset);
    const { blocks } = parseHtmlToDoc(decoded.text);
    return {
      blocks,
      attachments: [],
      rawTextParts: [decoded.text],
      hasRichHtml: true,
    };
  }

  if (mimeType === 'text/plain' || mimeType.startsWith('text/')) {
    const decoded = decodePartBody(body, transferEncoding, contentType.params.charset);
    const normalized = decoded.text.replace(/\r\n/g, '\n').trim();
    const blocks: ParagraphBlock[] = normalized
      ? normalized
          .split(/\n{2,}/)
          .map((chunk) => chunk.trim())
          .filter(Boolean)
          .map((chunk) => ({ type: 'paragraph', text: chunk }))
      : [];
    return {
      blocks,
      attachments: [],
      rawTextParts: normalized ? [normalized] : [],
      hasRichHtml: false,
    };
  }

  return {
    blocks: [],
    attachments: attachmentName
      ? [
          {
            filename: attachmentName,
            sizeBytes: estimateAttachmentBytes(body, transferEncoding),
          },
        ]
      : [],
    rawTextParts: [],
    hasRichHtml: false,
  };
}

function formatByteSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function parseEml(filename: string, raw: string): DocIR {
  const { headerBlock } = splitHeadersAndBody(raw);
  const headers = parseHeaders(headerBlock);

  const subject = headers.has('subject')
    ? decodeMimeWord(headers.get('subject')!)
    : undefined;
  const from = headers.has('from') ? decodeMimeWord(headers.get('from')!) : undefined;
  const to = headers.has('to') ? decodeMimeWord(headers.get('to')!) : undefined;
  const date = headers.has('date') ? decodeMimeWord(headers.get('date')!) : undefined;

  const parsed = parseMimeEntity(raw);
  const attachmentNames = parsed.attachments.map(
    (att) => `${att.filename} (${formatByteSize(att.sizeBytes)})`,
  );

  const meta: DocMeta = {
    fileName: filename,
    fileType: 'eml',
  };
  if (subject) {
    meta.title = subject;
    meta.subject = subject;
  }
  if (from) {
    meta.author = from;
    meta.from = from;
  }
  if (to) meta.to = to;
  if (date) meta.date = date;
  if (attachmentNames.length > 0) {
    meta.attachments = attachmentNames.join(', ');
  }

  const blocks: DocBlock[] = [];
  if (subject) {
    blocks.push({ type: 'heading', level: 1, text: subject });
  }

  const headerLines: string[] = [];
  if (from) headerLines.push(`From: ${from}`);
  if (to) headerLines.push(`To: ${to}`);
  if (date) headerLines.push(`Date: ${date}`);
  if (attachmentNames.length > 0) {
    headerLines.push(`Attachments: ${attachmentNames.join(', ')}`);
  }
  if (headerLines.length > 0) {
    blocks.push({ type: 'paragraph', text: headerLines.join('\n') });
  }
  blocks.push(...parsed.blocks);

  const rawText = [
    ...headerLines,
    ...parsed.rawTextParts,
  ]
    .filter(Boolean)
    .join('\n\n');

  return {
    meta,
    rawText: rawText || undefined,
    blocks,
  };
}

const RTF_IGNORABLE_DESTINATIONS = new Set([
  'fonttbl',
  'colortbl',
  'stylesheet',
  'info',
  'pict',
  'object',
  'header',
  'footer',
  'headerl',
  'headerr',
  'headerf',
  'footerl',
  'footerr',
  'footerf',
  'footnote',
  'fldinst',
  'xe',
  'tc',
  'rxe',
  'bkmkstart',
  'bkmkend',
  'listtable',
  'listoverridetable',
  'revtbl',
  'rsidtbl',
  'pgdsctbl',
  'themedata',
  'colorschememapping',
  'latentstyles',
  'datastore',
  'xmlnstbl',
  'mmathpr',
  'panose',
  'falt',
  'datafield',
]);

interface RtfGroupState {
  uc: number;
  codepage: number;
  fontId: number;
  skip: boolean;
  inFontTbl: boolean;
}

function codepageToCharset(codepage: number): string {
  switch (codepage) {
    case 949:
      return 'euc-kr';
    case 65001:
      return 'utf-8';
    case 932:
      return 'shift_jis';
    case 936:
      return 'gbk';
    case 950:
      return 'big5';
    default:
      return 'windows-1252';
  }
}

export function parseRtf(filename: string, raw: string): DocIR {
  const stack: RtfGroupState[] = [
    { uc: 1, codepage: 1252, fontId: 0, skip: false, inFontTbl: false },
  ];
  const fontCodepages = new Map<number, number>();
  let currentHexBytes: number[] = [];
  let skipFallbackChars = 0;
  let output = '';
  let i = 0;

  const state = (): RtfGroupState => stack[stack.length - 1];

  const flushHexBytes = (): void => {
    if (currentHexBytes.length === 0) return;
    const st = state();
    const effectiveCp = fontCodepages.get(st.fontId) ?? st.codepage;
    output += decodeBytesWithCharset(
      new Uint8Array(currentHexBytes),
      codepageToCharset(effectiveCp),
    );
    currentHexBytes = [];
  };

  while (i < raw.length) {
    const ch = raw[i];

    if (ch === '{') {
      flushHexBytes();
      const parent = state();
      stack.push({ ...parent });
      i++;
      continue;
    }

    if (ch === '}') {
      flushHexBytes();
      if (stack.length > 1) stack.pop();
      i++;
      continue;
    }

    if (ch === '\r' || ch === '\n') {
      i++;
      continue;
    }

    if (ch === '\\') {
      const next = raw[i + 1];
      if (next === undefined) break;

      // Escaped literal characters \{ \} \\ \~ \_ \-
      if (next === '\\' || next === '{' || next === '}') {
        flushHexBytes();
        i += 2;
        if (!state().skip) {
          if (skipFallbackChars > 0) skipFallbackChars--;
          else output += next;
        }
        continue;
      }

      if (next === '~') {
        flushHexBytes();
        i += 2;
        if (!state().skip) {
          if (skipFallbackChars > 0) skipFallbackChars--;
          else output += ' ';
        }
        continue;
      }

      if (next === '_') {
        flushHexBytes();
        i += 2;
        if (!state().skip) {
          if (skipFallbackChars > 0) skipFallbackChars--;
          else output += '-';
        }
        continue;
      }

      if (next === '-') {
        flushHexBytes();
        i += 2;
        continue;
      }

      if (next === '*') {
        flushHexBytes();
        state().skip = true;
        i += 2;
        continue;
      }

      // Hex escape \'xx
      if (next === "'" && i + 3 < raw.length && /^[0-9a-fA-F]{2}$/.test(raw.slice(i + 2, i + 4))) {
        const byteVal = Number.parseInt(raw.slice(i + 2, i + 4), 16);
        i += 4;
        if (!state().skip) {
          if (skipFallbackChars > 0) {
            skipFallbackChars--;
          } else {
            currentHexBytes.push(byteVal);
          }
        }
        continue;
      }

      // Control word \word[param][space]
      const wordMatch = /^\\([a-zA-Z]+)(-?\d+)? ?/.exec(raw.slice(i));
      if (wordMatch) {
        const word = wordMatch[1].toLowerCase();
        const param = wordMatch[2] !== undefined ? Number.parseInt(wordMatch[2], 10) : undefined;
        i += wordMatch[0].length;

        if (word === 'fonttbl') {
          flushHexBytes();
          state().inFontTbl = true;
          state().skip = true;
          continue;
        }

        if (state().inFontTbl) {
          if (word === 'f' && param !== undefined) {
            state().fontId = param;
          } else if (word === 'fcharset' && param === 129) {
            fontCodepages.set(state().fontId, 949);
          } else if (word === 'cpg' && param !== undefined) {
            fontCodepages.set(state().fontId, param);
          }
          continue;
        }

        if (RTF_IGNORABLE_DESTINATIONS.has(word)) {
          flushHexBytes();
          state().skip = true;
          continue;
        }

        if (word === 'ansicpg' || word === 'cpg') {
          if (param !== undefined) state().codepage = param;
          continue;
        }

        if ((word === 'lang' || word === 'deflang') && param === 1042) {
          if (state().codepage === 1252) state().codepage = 949;
          continue;
        }

        if (word === 'f' && param !== undefined) {
          flushHexBytes();
          state().fontId = param;
          continue;
        }

        if (word === 'uc' && param !== undefined) {
          state().uc = Math.max(0, param);
          continue;
        }

        if (state().skip) continue;

        if (word === 'u' && param !== undefined) {
          flushHexBytes();
          const codeUnit = param < 0 ? param + 65536 : param;
          output += String.fromCharCode(codeUnit);
          skipFallbackChars = state().uc;
          continue;
        }

        flushHexBytes();

        switch (word) {
          case 'par':
          case 'line':
            output += '\n';
            break;
          case 'tab':
            output += '\t';
            break;
          case 'emdash':
            output += '—';
            break;
          case 'endash':
            output += '–';
            break;
          case 'lquote':
            output += '‘';
            break;
          case 'rquote':
            output += '’';
            break;
          case 'ldblquote':
            output += '“';
            break;
          case 'rdblquote':
            output += '”';
            break;
          case 'bullet':
            output += '•';
            break;
          default:
            break;
        }
        continue;
      }

      // Unknown backslash sequence
      flushHexBytes();
      i += 2;
      continue;
    }

    // Regular character
    if (!state().skip) {
      if (skipFallbackChars > 0) {
        skipFallbackChars--;
      } else {
        flushHexBytes();
        output += ch;
      }
    }
    i++;
  }

  flushHexBytes();

  const lines = output
    .split('\n')
    .map((line) => line.replace(/[ \t]+$/g, '').trim())
    .filter(Boolean);

  const blocks: DocBlock[] = lines.map((line) => ({
    type: 'paragraph',
    text: line,
  }));

  return {
    meta: { fileName: filename, fileType: 'rtf' },
    rawText: raw,
    blocks,
  };
}

function parseXmlAttr(tagStr: string, attrName: string): string | undefined {
  const re = new RegExp(
    `(?:^|\\s)${attrName}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`,
    'i',
  );
  const m = re.exec(tagStr);
  if (!m) return undefined;
  return decodeHtmlEntities(m[1] ?? m[2] ?? '');
}

function resolveZipRelativePath(baseFilePath: string, href: string): string {
  const cleanHref = href.split('#')[0].split('?')[0];
  let decodedHref = cleanHref;
  try {
    decodedHref = decodeURIComponent(cleanHref);
  } catch {
    decodedHref = cleanHref;
  }

  const baseDir = baseFilePath.includes('/')
    ? baseFilePath.slice(0, baseFilePath.lastIndexOf('/') + 1)
    : '';
  const combined = decodedHref.startsWith('/')
    ? decodedHref.slice(1)
    : `${baseDir}${decodedHref}`;

  const resolved: string[] = [];
  for (const seg of combined.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      resolved.pop();
    } else {
      resolved.push(seg);
    }
  }
  return resolved.join('/');
}

export async function parseEpub(filename: string, buf: ArrayBuffer): Promise<DocIR> {
  const jszipMod = await import('jszip');
  const JSZip =
    (jszipMod as unknown as { default?: typeof jszipMod }).default ?? jszipMod;
  const zip = await JSZip.loadAsync(buf);

  const findZipFile = (targetPath: string) => {
    const exact = zip.file(targetPath);
    if (exact) return exact;
    const lowerTarget = targetPath.toLowerCase();
    for (const [key, entry] of Object.entries(zip.files)) {
      if (!entry.dir && key.toLowerCase() === lowerTarget) {
        return entry;
      }
    }
    return null;
  };

  let opfPath: string | undefined;
  const containerEntry = findZipFile('META-INF/container.xml');
  if (containerEntry) {
    const containerXml = await containerEntry.async('string');
    const rootfileMatch = /<rootfile\b([^>]+)>/i.exec(containerXml);
    if (rootfileMatch) {
      opfPath = parseXmlAttr(rootfileMatch[1], 'full-path');
    }
  }

  if (!opfPath) {
    const opfEntryName = Object.keys(zip.files).find(
      (k) => !zip.files[k].dir && k.toLowerCase().endsWith('.opf'),
    );
    opfPath = opfEntryName;
  }

  if (!opfPath) {
    throw new Error('Invalid EPUB: missing container.xml and OPF package file');
  }

  const opfEntry = findZipFile(opfPath);
  if (!opfEntry) {
    throw new Error(`Invalid EPUB: OPF file not found at ${opfPath}`);
  }

  const opfXml = await opfEntry.async('string');

  const titleMatch = /<(?:[a-zA-Z0-9_-]+:)?title\b[^>]*>([\s\S]*?)<\/(?:[a-zA-Z0-9_-]+:)?title>/i.exec(
    opfXml,
  );
  const creatorMatch = /<(?:[a-zA-Z0-9_-]+:)?creator\b[^>]*>([\s\S]*?)<\/(?:[a-zA-Z0-9_-]+:)?creator>/i.exec(
    opfXml,
  );
  const title = titleMatch ? decodeHtmlEntities(titleMatch[1].trim()) : undefined;
  const author = creatorMatch ? decodeHtmlEntities(creatorMatch[1].trim()) : undefined;

  const manifest = new Map<string, { href: string; mediaType: string }>();
  const itemRe = /<item\b([^>]+?)\/?\s*>/gi;
  let itemMatch: RegExpExecArray | null;
  while ((itemMatch = itemRe.exec(opfXml)) !== null) {
    const id = parseXmlAttr(itemMatch[1], 'id');
    const href = parseXmlAttr(itemMatch[1], 'href');
    const mediaType = (parseXmlAttr(itemMatch[1], 'media-type') ?? '').toLowerCase();
    if (id && href) {
      manifest.set(id, { href, mediaType });
    }
  }

  const spineIds: string[] = [];
  const itemrefRe = /<itemref\b([^>]+?)\/?\s*>/gi;
  let refMatch: RegExpExecArray | null;
  while ((refMatch = itemrefRe.exec(opfXml)) !== null) {
    const idref = parseXmlAttr(refMatch[1], 'idref');
    if (idref) spineIds.push(idref);
  }

  const blocks: DocBlock[] = [];
  const rawHtmlChunks: string[] = [];

  for (const idref of spineIds) {
    const item = manifest.get(idref);
    if (!item) continue;
    const isHtmlLike =
      item.mediaType.includes('html') ||
      /\.(xhtml|html|htm)$/i.test(item.href);
    if (!isHtmlLike) continue;

    const chapterPath = resolveZipRelativePath(opfPath, item.href);
    const chapterEntry = findZipFile(chapterPath);
    if (!chapterEntry) continue;

    const xhtml = await chapterEntry.async('string');
    rawHtmlChunks.push(xhtml);
    const parsedChapter = parseHtmlToDoc(xhtml);
    if (parsedChapter.blocks.length > 0) {
      blocks.push({
        type: 'section',
        blocks: parsedChapter.blocks,
      });
    }
  }

  const meta: DocMeta = {
    fileName: filename,
    fileType: 'epub',
  };
  if (title) meta.title = title;
  if (author) meta.author = author;

  return {
    meta,
    rawText: rawHtmlChunks.join('\n') || undefined,
    blocks,
  };
}
