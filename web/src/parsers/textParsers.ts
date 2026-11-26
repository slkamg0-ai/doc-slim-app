import type {
  CodeBlock,
  DocBlock,
  DocIR,
  HeadingBlock,
  ListBlock,
  ParagraphBlock,
  TableBlock,
  TableCell,
} from '../core/ir';

interface HtmlElement {
  kind: 'element';
  tag: string;
  attrs: Record<string, string>;
  children: HtmlNode[];
}

interface HtmlText {
  kind: 'text';
  text: string;
}

type HtmlNode = HtmlElement | HtmlText;

const VOID_HTML_TAGS = new Set([
  'area',
  'base',
  'br',
  'col',
  'embed',
  'hr',
  'img',
  'input',
  'link',
  'meta',
  'param',
  'source',
  'track',
  'wbr',
]);

const SKIP_HTML_TAGS = new Set([
  'script',
  'style',
  'noscript',
  'template',
  'svg',
]);

const BLOCK_HTML_TAGS = new Set([
  'address',
  'article',
  'aside',
  'blockquote',
  'body',
  'dd',
  'details',
  'dialog',
  'div',
  'dl',
  'dt',
  'fieldset',
  'figcaption',
  'figure',
  'footer',
  'form',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'header',
  'hgroup',
  'hr',
  'html',
  'li',
  'main',
  'nav',
  'ol',
  'p',
  'pre',
  'section',
  'table',
  'ul',
]);

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  ndash: '–',
  mdash: '—',
  copy: '©',
  reg: '®',
  trade: '™',
  hellip: '…',
  middot: '·',
};

export function decodeHtmlEntities(input: string): string {
  return input.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z]+);/g, (full, entity: string) => {
    if (entity.startsWith('#x') || entity.startsWith('#X')) {
      const code = Number.parseInt(entity.slice(2), 16);
      return Number.isFinite(code) && code > 0 ? String.fromCodePoint(code) : full;
    }
    if (entity.startsWith('#')) {
      const code = Number.parseInt(entity.slice(1), 10);
      return Number.isFinite(code) && code > 0 ? String.fromCodePoint(code) : full;
    }
    return NAMED_ENTITIES[entity] ?? NAMED_ENTITIES[entity.toLowerCase()] ?? full;
  });
}

function normalizeExt(ext: string): string {
  const lower = ext.trim().toLowerCase();
  return lower.startsWith('.') ? lower : `.${lower}`;
}

function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

function parseDelimitedRows(rawText: string, delimiter: ',' | '\t'): string[][] {
  const text = stripBom(rawText).replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  if (text.length === 0) return [];

  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];

    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }

    if (ch === '"' && field.length === 0) {
      inQuotes = true;
    } else if (ch === delimiter) {
      row.push(field);
      field = '';
    } else if (ch === '\n') {
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else {
      field += ch;
    }
  }

  if (field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push(row);
  }

  // Drop trailing empty line artifact when input ended with '\n'
  if (rows.length > 0) {
    const last = rows[rows.length - 1];
    if (last.length === 1 && last[0] === '' && text.endsWith('\n')) {
      rows.pop();
    }
  }

  return rows;
}

function parseAttributes(attrSource: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const attrRe = /([a-zA-Z0-9_:-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  let match: RegExpExecArray | null;
  while ((match = attrRe.exec(attrSource)) !== null) {
    const key = match[1].toLowerCase();
    const rawVal = match[2] ?? match[3] ?? match[4] ?? '';
    attrs[key] = decodeHtmlEntities(rawVal);
  }
  return attrs;
}

function parseHtmlWithFallback(html: string): HtmlElement {
  const root: HtmlElement = {
    kind: 'element',
    tag: 'root',
    attrs: {},
    children: [],
  };
  const stack: HtmlElement[] = [root];
  let cursor = 0;
  const len = html.length;

  const currentParent = (): HtmlElement => stack[stack.length - 1];

  const closeTag = (tagName: string): void => {
    for (let i = stack.length - 1; i >= 1; i--) {
      if (stack[i].tag === tagName) {
        stack.length = i;
        return;
      }
    }
  };

  while (cursor < len) {
    const lt = html.indexOf('<', cursor);
    if (lt === -1) {
      const tail = decodeHtmlEntities(html.slice(cursor));
      if (tail) currentParent().children.push({ kind: 'text', text: tail });
      break;
    }

    if (lt > cursor) {
      const chunk = decodeHtmlEntities(html.slice(cursor, lt));
      if (chunk) currentParent().children.push({ kind: 'text', text: chunk });
    }

    if (html.startsWith('<!--', lt)) {
      const endComment = html.indexOf('-->', lt + 4);
      cursor = endComment === -1 ? len : endComment + 3;
      continue;
    }

    if (html.startsWith('<!', lt) || html.startsWith('<?', lt)) {
      const gt = html.indexOf('>', lt + 2);
      cursor = gt === -1 ? len : gt + 1;
      continue;
    }

    const gt = html.indexOf('>', lt + 1);
    if (gt === -1) {
      const rest = decodeHtmlEntities(html.slice(lt));
      if (rest) currentParent().children.push({ kind: 'text', text: rest });
      break;
    }

    const tagBody = html.slice(lt + 1, gt).trim();
    cursor = gt + 1;
    if (!tagBody) continue;

    if (tagBody.startsWith('/')) {
      const closingName = tagBody.slice(1).trim().toLowerCase().split(/\s+/)[0];
      if (closingName) closeTag(closingName);
      continue;
    }

    const selfClosing = tagBody.endsWith('/');
    const cleanBody = selfClosing ? tagBody.slice(0, -1).trim() : tagBody;
    const spaceIdx = cleanBody.search(/[\s/]/);
    const tagName = (spaceIdx === -1 ? cleanBody : cleanBody.slice(0, spaceIdx)).toLowerCase();
    if (!tagName) continue;

    if (SKIP_HTML_TAGS.has(tagName)) {
      if (!selfClosing) {
        const closeRe = new RegExp(`</\\s*${tagName}\\s*>`, 'i');
        const closeMatch = closeRe.exec(html.slice(cursor));
        cursor = closeMatch ? cursor + closeMatch.index + closeMatch[0].length : len;
      }
      continue;
    }

    const attrPart = spaceIdx === -1 ? '' : cleanBody.slice(spaceIdx + 1);
    const attrs = attrPart ? parseAttributes(attrPart) : {};

    // Implicit closing for common unclosed HTML tags
    const parentTag = currentParent().tag;
    if (tagName === 'li' && parentTag === 'li') closeTag('li');
    if ((tagName === 'td' || tagName === 'th') && (parentTag === 'td' || parentTag === 'th')) {
      closeTag(parentTag);
    }
    if (tagName === 'tr') {
      if (parentTag === 'td' || parentTag === 'th') closeTag(parentTag);
      if (currentParent().tag === 'tr') closeTag('tr');
    }
    if (tagName === 'p' && parentTag === 'p') closeTag('p');

    const elem: HtmlElement = {
      kind: 'element',
      tag: tagName,
      attrs,
      children: [],
    };
    currentParent().children.push(elem);

    if (!selfClosing && !VOID_HTML_TAGS.has(tagName)) {
      stack.push(elem);
    }
  }

  return root;
}

function adaptDomElement(el: Element): HtmlElement {
  const attrs: Record<string, string> = {};
  for (let i = 0; i < el.attributes.length; i++) {
    const attr = el.attributes[i];
    attrs[attr.name.toLowerCase()] = attr.value;
  }

  const children: HtmlNode[] = [];
  for (let i = 0; i < el.childNodes.length; i++) {
    const child = el.childNodes[i];
    if (child.nodeType === 3) {
      const value = child.nodeValue ?? '';
      if (value) children.push({ kind: 'text', text: value });
    } else if (child.nodeType === 1) {
      const childEl = child as Element;
      const childTag = childEl.tagName.toLowerCase();
      if (!SKIP_HTML_TAGS.has(childTag)) {
        children.push(adaptDomElement(childEl));
      }
    }
  }

  return {
    kind: 'element',
    tag: el.tagName.toLowerCase(),
    attrs,
    children,
  };
}

function parseHtmlToTree(html: string): { title?: string; body: HtmlElement } {
  if (typeof DOMParser !== 'undefined') {
    const doc = new DOMParser().parseFromString(html, 'text/html');
    const title = doc.title ? doc.title.trim() : undefined;
    const bodyEl = doc.body ?? doc.documentElement;
    return {
      title: title || undefined,
      body: adaptDomElement(bodyEl),
    };
  }

  const root = parseHtmlWithFallback(html);
  const titleEl = findFirstTag(root, 'title');
  const title = titleEl ? extractInlineText(titleEl).trim() : undefined;
  const bodyEl = findFirstTag(root, 'body') ?? root;
  return {
    title: title || undefined,
    body: bodyEl,
  };
}

function findFirstTag(node: HtmlElement, tag: string): HtmlElement | undefined {
  for (const child of node.children) {
    if (child.kind === 'element') {
      if (child.tag === tag) return child;
      const nested = findFirstTag(child, tag);
      if (nested) return nested;
    }
  }
  return undefined;
}

function extractInlineText(node: HtmlNode): string {
  if (node.kind === 'text') {
    return node.text.replace(/[ \t\r\n]+/g, ' ');
  }
  if (node.tag === 'br') return '\n';
  if (node.tag === 'img') return node.attrs.alt ?? '';

  let buf = '';
  for (const child of node.children) {
    buf += extractInlineText(child);
  }
  return buf;
}

function normalizeInlineWhitespace(text: string): string {
  return text
    .split('\n')
    .map((line) => line.replace(/[ \t]+/g, ' ').trim())
    .filter((line, idx, arr) => line.length > 0 || (idx > 0 && idx < arr.length - 1))
    .join('\n')
    .trim();
}

function extractPreText(node: HtmlNode): string {
  if (node.kind === 'text') return node.text;
  if (node.tag === 'br') return '\n';
  return node.children.map(extractPreText).join('');
}

function extractTableBlock(tableEl: HtmlElement): TableBlock | undefined {
  const captionEl = findFirstTag(tableEl, 'caption');
  const caption = captionEl ? normalizeInlineWhitespace(extractInlineText(captionEl)) : undefined;

  const rows: TableCell[][] = [];
  const trElements: HtmlElement[] = [];

  const collectRows = (container: HtmlElement, inThead: boolean): Array<{ tr: HtmlElement; inThead: boolean }> => {
    const collected: Array<{ tr: HtmlElement; inThead: boolean }> = [];
    for (const child of container.children) {
      if (child.kind !== 'element') continue;
      if (child.tag === 'tr') {
        collected.push({ tr: child, inThead });
      } else if (child.tag === 'thead' || child.tag === 'tbody' || child.tag === 'tfoot') {
        collected.push(...collectRows(child, child.tag === 'thead' || inThead));
      }
    }
    return collected;
  };

  const rowEntries = collectRows(tableEl, false);
  for (const entry of rowEntries) {
    trElements.push(entry.tr);
    const cells: TableCell[] = [];
    for (const child of entry.tr.children) {
      if (child.kind !== 'element') continue;
      if (child.tag !== 'th' && child.tag !== 'td') continue;

      const text = normalizeInlineWhitespace(extractInlineText(child));
      const colspan = Number.parseInt(child.attrs.colspan ?? '', 10);
      const rowspan = Number.parseInt(child.attrs.rowspan ?? '', 10);
      const cell: TableCell = {
        text,
        isHeader: child.tag === 'th' || entry.inThead || undefined,
      };
      if (Number.isFinite(colspan) && colspan > 1) cell.colspan = colspan;
      if (Number.isFinite(rowspan) && rowspan > 1) cell.rowspan = rowspan;
      cells.push(cell);
    }
    if (cells.length > 0) rows.push(cells);
  }

  if (rows.length === 0) return undefined;
  const firstRowIsHeader = rows[0].some((c) => c.isHeader);

  return {
    type: 'table',
    caption: caption || undefined,
    hasHeader: firstRowIsHeader || undefined,
    rows,
  };
}

function extractListBlock(listEl: HtmlElement): ListBlock | undefined {
  const ordered = listEl.tag === 'ol';
  const items: string[] = [];
  for (const child of listEl.children) {
    if (child.kind === 'element' && child.tag === 'li') {
      const text = normalizeInlineWhitespace(extractInlineText(child));
      if (text) items.push(text);
    }
  }
  if (items.length === 0) return undefined;
  return { type: 'list', ordered, items };
}

function hasBlockDescendant(el: HtmlElement): boolean {
  for (const child of el.children) {
    if (child.kind === 'element') {
      if (BLOCK_HTML_TAGS.has(child.tag) || hasBlockDescendant(child)) {
        return true;
      }
    }
  }
  return false;
}

function collectBlocks(node: HtmlElement, blocks: DocBlock[]): void {
  let inlineBuffer = '';

  const flushInline = (): void => {
    const text = normalizeInlineWhitespace(inlineBuffer);
    inlineBuffer = '';
    if (text) {
      blocks.push({ type: 'paragraph', text } satisfies ParagraphBlock);
    }
  };

  for (const child of node.children) {
    if (child.kind === 'text') {
      inlineBuffer += child.text.replace(/[ \t\r\n]+/g, ' ');
      continue;
    }

    if (child.tag === 'head' || child.tag === 'title') {
      continue;
    }

    if (/^h[1-6]$/.test(child.tag)) {
      flushInline();
      const level = Number.parseInt(child.tag[1], 10) as HeadingBlock['level'];
      const text = normalizeInlineWhitespace(extractInlineText(child));
      if (text) blocks.push({ type: 'heading', level, text });
      continue;
    }

    if (child.tag === 'table') {
      flushInline();
      const table = extractTableBlock(child);
      if (table) blocks.push(table);
      continue;
    }

    if (child.tag === 'ul' || child.tag === 'ol') {
      flushInline();
      const list = extractListBlock(child);
      if (list) blocks.push(list);
      continue;
    }

    if (child.tag === 'pre') {
      flushInline();
      const codeChild = findFirstTag(child, 'code');
      const cls = codeChild?.attrs.class ?? child.attrs.class ?? '';
      const langMatch = /language-([a-zA-Z0-9_-]+)/.exec(cls);
      const text = extractPreText(codeChild ?? child).replace(/^\n+|\n+$/g, '');
      if (text) {
        blocks.push({
          type: 'code',
          language: langMatch?.[1],
          text,
        } satisfies CodeBlock);
      }
      continue;
    }

    if (child.tag === 'hr') {
      flushInline();
      continue;
    }

    if (BLOCK_HTML_TAGS.has(child.tag)) {
      flushInline();
      if (hasBlockDescendant(child)) {
        collectBlocks(child, blocks);
      } else {
        const text = normalizeInlineWhitespace(extractInlineText(child));
        if (text) blocks.push({ type: 'paragraph', text });
      }
      continue;
    }

    // Inline element
    inlineBuffer += extractInlineText(child);
  }

  flushInline();
}

export function parseHtmlToDoc(html: string): { title?: string; blocks: DocBlock[] } {
  const { title, body } = parseHtmlToTree(html);
  const blocks: DocBlock[] = [];
  collectBlocks(body, blocks);
  return { title, blocks };
}

function splitMarkdownPipeRow(line: string): string[] {
  let trimmed = line.trim();
  if (trimmed.startsWith('|')) trimmed = trimmed.slice(1);
  if (trimmed.endsWith('|')) trimmed = trimmed.slice(0, -1);

  const cells: string[] = [];
  let cur = '';
  for (let i = 0; i < trimmed.length; i++) {
    if (trimmed[i] === '\\' && trimmed[i + 1] === '|') {
      cur += '|';
      i++;
    } else if (trimmed[i] === '|') {
      cells.push(cur.trim());
      cur = '';
    } else {
      cur += trimmed[i];
    }
  }
  cells.push(cur.trim());
  return cells;
}

function isMarkdownTableSeparator(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed.includes('|') || !trimmed.includes('-')) return false;
  const cells = splitMarkdownPipeRow(trimmed);
  return cells.length > 0 && cells.every((c) => /^:?-{3,}:?$/.test(c));
}

const FENCE_OPEN_RE = /^(`{3,}|~{3,})\s*([a-zA-Z0-9_-]*)\s*$/;

function isClosingFence(trimmedLine: string, openingFence: string): boolean {
  const closeMatch = /^(`{3,}|~{3,})\s*$/.exec(trimmedLine);
  if (!closeMatch) return false;
  return closeMatch[1][0] === openingFence[0] && closeMatch[1].length >= openingFence.length;
}

function parseMarkdownToBlocks(rawText: string): DocBlock[] {
  const lines = stripBom(rawText).replace(/\r\n/g, '\n').split('\n');
  const blocks: DocBlock[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();

    if (!trimmed) {
      i++;
      continue;
    }

    // Fenced code block
    const fenceMatch = FENCE_OPEN_RE.exec(trimmed);
    if (fenceMatch) {
      const fence = fenceMatch[1];
      const lang = fenceMatch[2] || undefined;
      i++;
      const codeLines: string[] = [];
      while (i < lines.length && !isClosingFence(lines[i].trim(), fence)) {
        codeLines.push(lines[i]);
        i++;
      }
      if (i < lines.length) i++;
      blocks.push({ type: 'code', language: lang, text: codeLines.join('\n') });
      continue;
    }

    // ATX Heading
    const headingMatch = /^(#{1,6})\s+(.+)$/.exec(trimmed);
    if (headingMatch) {
      const level = headingMatch[1].length as HeadingBlock['level'];
      blocks.push({ type: 'heading', level, text: headingMatch[2].trim() });
      i++;
      continue;
    }

    // GFM Pipe Table
    if (
      line.includes('|') &&
      i + 1 < lines.length &&
      isMarkdownTableSeparator(lines[i + 1])
    ) {
      const headerCells = splitMarkdownPipeRow(line);
      const tableRows: TableCell[][] = [
        headerCells.map((text) => ({ text, isHeader: true })),
      ];
      i += 2;
      while (i < lines.length && lines[i].trim().includes('|')) {
        const rowCells = splitMarkdownPipeRow(lines[i]);
        tableRows.push(rowCells.map((text) => ({ text })));
        i++;
      }
      blocks.push({ type: 'table', hasHeader: true, rows: tableRows });
      continue;
    }

    // List
    const unorderedMatch = /^[-*+]\s+(.+)$/.exec(trimmed);
    const orderedMatch = /^\d+\.\s+(.+)$/.exec(trimmed);
    if (unorderedMatch || orderedMatch) {
      const ordered = Boolean(orderedMatch);
      const items: string[] = [];
      while (i < lines.length) {
        const curTrim = lines[i].trim();
        const m = ordered
          ? /^\d+\.\s+(.+)$/.exec(curTrim)
          : /^[-*+]\s+(.+)$/.exec(curTrim);
        if (!m) break;
        items.push(m[1].trim());
        i++;
      }
      blocks.push({ type: 'list', ordered, items });
      continue;
    }

    // Paragraph
    const paraLines: string[] = [];
    while (i < lines.length) {
      const cur = lines[i];
      const curTrim = cur.trim();
      if (
        !curTrim ||
        FENCE_OPEN_RE.test(curTrim) ||
        /^#{1,6}\s+/.test(curTrim) ||
        /^[-*+]\s+/.test(curTrim) ||
        /^\d+\.\s+/.test(curTrim) ||
        (cur.includes('|') && i + 1 < lines.length && isMarkdownTableSeparator(lines[i + 1]))
      ) {
        break;
      }
      paraLines.push(cur);
      i++;
    }
    if (paraLines.length > 0) {
      blocks.push({ type: 'paragraph', text: paraLines.join('\n') });
    }
  }

  return blocks;
}

function isPlainRecord(val: unknown): val is Record<string, unknown> {
  return typeof val === 'object' && val !== null && !Array.isArray(val);
}

function stringifyCellScalar(val: unknown): string {
  if (val === null || val === undefined) return '';
  if (typeof val === 'string') return val;
  if (typeof val === 'number' || typeof val === 'boolean') return String(val);
  return JSON.stringify(val);
}

function tryObjectsToTable(records: unknown[]): TableBlock | undefined {
  if (records.length === 0 || !records.every(isPlainRecord)) return undefined;

  const keys: string[] = [];
  const keySet = new Set<string>();
  for (const rec of records) {
    for (const k of Object.keys(rec)) {
      if (!keySet.has(k)) {
        keySet.add(k);
        keys.push(k);
      }
    }
  }
  if (keys.length === 0) return undefined;

  const rows: TableCell[][] = [
    keys.map((k) => ({ text: k, isHeader: true })),
    ...records.map((rec) =>
      keys.map((k) => ({ text: stringifyCellScalar(rec[k]) })),
    ),
  ];

  return {
    type: 'table',
    hasHeader: true,
    rows,
  };
}

function parseJsonBlocks(text: string): DocBlock[] {
  const clean = stripBom(text).trim();
  if (!clean) return [];
  try {
    const parsed: unknown = JSON.parse(clean);
    if (Array.isArray(parsed)) {
      const table = tryObjectsToTable(parsed);
      if (table) return [table];
    }
    return [{ type: 'code', language: 'json', text: JSON.stringify(parsed) }];
  } catch {
    return [{ type: 'code', language: 'json', text: clean }];
  }
}

function parseJsonlBlocks(text: string): DocBlock[] {
  const lines = stripBom(text)
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length === 0) return [];

  const parsedItems: unknown[] = [];
  let allValidJson = true;
  for (const line of lines) {
    try {
      parsedItems.push(JSON.parse(line));
    } catch {
      allValidJson = false;
      break;
    }
  }

  if (allValidJson) {
    const table = tryObjectsToTable(parsedItems);
    if (table) return [table];
    return [
      {
        type: 'code',
        language: 'jsonl',
        text: parsedItems.map((item) => JSON.stringify(item)).join('\n'),
      },
    ];
  }

  return [{ type: 'code', language: 'jsonl', text: lines.join('\n') }];
}

function normalizeCodeText(text: string): string {
  return stripBom(text)
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function parseTextLike(filename: string, ext: string, text: string): DocIR {
  const normalizedExt = normalizeExt(ext);
  const fileType = normalizedExt.slice(1);

  if (normalizedExt === '.csv' || normalizedExt === '.tsv') {
    const delimiter = normalizedExt === '.tsv' ? '\t' : ',';
    const rows = parseDelimitedRows(text, delimiter);
    const hasHeader = rows.length >= 2;
    const blocks: DocBlock[] =
      rows.length === 0
        ? []
        : [
            {
              type: 'table',
              hasHeader,
              rows: rows.map((row, rowIdx) =>
                row.map((cell) => ({
                  text: cell,
                  isHeader: hasHeader && rowIdx === 0 ? true : undefined,
                })),
              ),
            },
          ];

    return {
      meta: { fileName: filename, fileType },
      rawText: text,
      blocks,
    };
  }

  if (normalizedExt === '.html' || normalizedExt === '.htm' || normalizedExt === '.xhtml') {
    const { title, blocks } = parseHtmlToDoc(stripBom(text));
    return {
      meta: {
        fileName: filename,
        fileType,
        ...(title ? { title } : {}),
      },
      rawText: text,
      blocks,
    };
  }

  if (normalizedExt === '.md' || normalizedExt === '.markdown') {
    return {
      meta: { fileName: filename, fileType },
      rawText: text,
      blocks: parseMarkdownToBlocks(text),
    };
  }

  if (normalizedExt === '.json') {
    return {
      meta: { fileName: filename, fileType },
      rawText: text,
      blocks: parseJsonBlocks(text),
    };
  }

  if (normalizedExt === '.jsonl' || normalizedExt === '.ndjson') {
    return {
      meta: { fileName: filename, fileType },
      rawText: text,
      blocks: parseJsonlBlocks(text),
    };
  }

  if (normalizedExt === '.txt' || normalizedExt === '.log') {
    const normalized = normalizeCodeText(text);
    const blocks: DocBlock[] = normalized
      ? normalized
          .split(/\n{2,}/)
          .map((chunk) => chunk.trim())
          .filter(Boolean)
          .map((chunk) => ({ type: 'paragraph', text: chunk }))
      : [];
    return {
      meta: { fileName: filename, fileType },
      rawText: text,
      blocks,
    };
  }

  // .yaml, .yml, .xml, and source/config code files
  const codeText = normalizeCodeText(text);
  return {
    meta: { fileName: filename, fileType },
    rawText: text,
    blocks: codeText
      ? [{ type: 'code', language: fileType === 'yml' ? 'yaml' : fileType, text: codeText }]
      : [],
  };
}
