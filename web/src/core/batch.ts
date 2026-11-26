import type { ConvertOptions } from './ir';
import {
  convertFileInBrowser,
  isIgnoredPath,
  type ConvertResult,
} from '../parsers/registry';
import { LocalEngineClient, shouldRouteToLocal } from './localClient';

export type BatchStatus = 'queued' | 'converting' | 'ok' | 'warning' | 'error';

export interface BatchItem {
  id: string;
  file?: File;
  filename: string;
  relativePath: string;
  sizeBytes: number;
  ext: string;
  status: BatchStatus;
  statusNote?: string;
  engine?: 'browser' | 'local';
  markdown: string;
  beforeTokens: number;
  afterTokens: number;
  reductionPct: number;
  recommendLocal?: boolean;
  outputExt?: string;
  outputBase64?: string;
  passthrough?: boolean;
}

export interface BatchSummary {
  total: number;
  ok: number;
  warning: number;
  error: number;
  beforeTokens: number;
  afterTokens: number;
  reductionPct: number;
}

export interface BatchInputItem {
  file: File;
  relativePath?: string;
}

export interface BatchRunOptions {
  localClient?: LocalEngineClient;
  localConnected?: boolean;
  onProgress?: (items: BatchItem[], summary: BatchSummary) => void;
  convertBrowserFn?: typeof convertFileInBrowser;
}

function getExt(filename: string): string {
  const base = filename.split(/[\\/]/).pop() ?? filename;
  const idx = base.lastIndexOf('.');
  if (idx <= 0) return '';
  return base.slice(idx).toLowerCase();
}

export function summarizeBatch(items: BatchItem[]): BatchSummary {
  let ok = 0;
  let warning = 0;
  let error = 0;
  let beforeTokens = 0;
  let afterTokens = 0;

  for (const item of items) {
    if (item.status === 'ok') ok += 1;
    else if (item.status === 'warning') warning += 1;
    else if (item.status === 'error') error += 1;

    if (item.status === 'ok' || item.status === 'warning') {
      beforeTokens += item.beforeTokens;
      afterTokens += item.afterTokens;
    }
  }

  const reductionPct =
    beforeTokens > 0
      ? Math.max(
          0,
          Math.round(((beforeTokens - afterTokens) / beforeTokens) * 1000) / 10,
        )
      : 0;

  return {
    total: items.length,
    ok,
    warning,
    error,
    beforeTokens,
    afterTokens,
    reductionPct,
  };
}

export async function runBatchConversion(
  inputs: BatchInputItem[],
  opts: ConvertOptions,
  runOpts: BatchRunOptions = {},
): Promise<{ items: BatchItem[]; summary: BatchSummary }> {
  const convertBrowser = runOpts.convertBrowserFn ?? convertFileInBrowser;
  const localConnected = Boolean(runOpts.localConnected && runOpts.localClient);

  const filteredInputs = inputs.filter((entry) => {
    const rel = (entry.relativePath ?? entry.file.name).replace(/\\/g, '/');
    return !isIgnoredPath(rel);
  });

  const items: BatchItem[] = filteredInputs.map((entry, idx) => {
    const rel = (entry.relativePath ?? entry.file.name).replace(/\\/g, '/');
    return {
      id: `${Date.now()}-${idx}`,
      file: entry.file,
      filename: entry.file.name,
      relativePath: rel,
      sizeBytes: entry.file.size,
      ext: getExt(entry.file.name),
      status: 'queued',
      markdown: '',
      beforeTokens: 0,
      afterTokens: 0,
      reductionPct: 0,
    };
  });

  runOpts.onProgress?.(items, summarizeBatch(items));

  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    const file = item.file;
    if (!file) continue;

    item.status = 'converting';
    runOpts.onProgress?.(items, summarizeBatch(items));

    const useLocal =
      localConnected &&
      shouldRouteToLocal(item.ext, item.sizeBytes, localConnected);

    try {
      let res: ConvertResult;
      if (useLocal && runOpts.localClient) {
        item.engine = 'local';
        res = await runOpts.localClient.convertUpload(
          file,
          item.relativePath,
          opts,
        );
      } else {
        item.engine = 'browser';
        res = await convertBrowser(file, item.relativePath, opts);
      }

      item.status = res.status;
      item.statusNote = res.statusNote;
      item.markdown = res.markdown;
      item.beforeTokens = res.beforeTokens;
      item.afterTokens = res.afterTokens;
      item.reductionPct = res.reductionPct;
      item.recommendLocal = res.recommendLocal;
      item.outputExt = res.outputExt ?? '.md';
      item.outputBase64 = res.outputBase64;
      item.passthrough = res.passthrough;
    } catch (err) {
      item.status = 'error';
      item.statusNote = err instanceof Error ? err.message : String(err);
      item.markdown = '';
      item.beforeTokens = 0;
      item.afterTokens = 0;
      item.reductionPct = 0;
    }

    runOpts.onProgress?.(items, summarizeBatch(items));
  }

  return { items, summary: summarizeBatch(items) };
}

interface TreeNode {
  dirs: Map<string, TreeNode>;
  files: string[];
}

function createTreeNode(): TreeNode {
  return { dirs: new Map(), files: [] };
}

function buildFolderTreeLines(paths: string[]): string[] {
  const root = createTreeNode();

  for (const rawPath of paths) {
    const parts = rawPath.replace(/\\/g, '/').split('/').filter(Boolean);
    if (parts.length === 0) continue;
    let node = root;
    for (let i = 0; i < parts.length - 1; i++) {
      const dir = parts[i];
      let child = node.dirs.get(dir);
      if (!child) {
        child = createTreeNode();
        node.dirs.set(dir, child);
      }
      node = child;
    }
    node.files.push(parts[parts.length - 1]);
  }

  const lines: string[] = [];
  const render = (node: TreeNode, indent: string): void => {
    const sortedDirs = [...node.dirs.keys()].sort((a, b) => a.localeCompare(b));
    for (const dir of sortedDirs) {
      lines.push(`${indent}${dir}/`);
      render(node.dirs.get(dir)!, `${indent}  `);
    }
    const sortedFiles = [...node.files].sort((a, b) => a.localeCompare(b));
    for (const file of sortedFiles) {
      lines.push(`${indent}${file}`);
    }
  };

  render(root, '');
  return lines;
}

export function isExportableItem(item: BatchItem): boolean {
  return (
    (item.status === 'ok' || item.status === 'warning') &&
    (item.markdown.trim().length > 0 || Boolean(item.outputBase64))
  );
}

export function isMarkdownOutputItem(item: BatchItem): boolean {
  return (
    (item.status === 'ok' || item.status === 'warning') &&
    !item.outputBase64 &&
    item.markdown.trim().length > 0
  );
}

export function base64ToBytes(b64: string): Uint8Array {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export function buildAiBundleMarkdown(items: BatchItem[]): string {
  const exportable = items.filter(isMarkdownOutputItem);
  if (exportable.length === 0) {
    return '';
  }

  const treeLines = buildFolderTreeLines(exportable.map((i) => i.relativePath));
  const summary = summarizeBatch(exportable);

  const header = [
    '# AI Context Bundle',
    '',
    `- Files: ${exportable.length}`,
    `- Tokens: ${summary.beforeTokens.toLocaleString()} -> ${summary.afterTokens.toLocaleString()} (-${summary.reductionPct}%)`,
    '',
    '## Folder Tree',
    '```text',
    ...treeLines,
    '```',
    '',
  ].join('\n');

  const body = exportable
    .map(
      (item) =>
        `=== FILE: ${item.relativePath} ===\n${item.markdown.trimEnd()}\n`,
    )
    .join('\n');

  return `${header}\n${body}`.trimEnd() + '\n';
}

export function toOutputArchivePath(
  relativePath: string,
  outputExt = '.md',
): string {
  const normalized = relativePath.replace(/\\/g, '/').replace(/^\/+/, '');
  const ext = outputExt.startsWith('.') ? outputExt : `.${outputExt}`;
  if (!normalized) return `document${ext}`;
  if (ext === '.md') {
    return normalized.toLowerCase().endsWith('.md')
      ? normalized
      : `${normalized}.md`;
  }
  const slashIdx = normalized.lastIndexOf('/');
  const dir = slashIdx >= 0 ? normalized.slice(0, slashIdx + 1) : '';
  const filename = slashIdx >= 0 ? normalized.slice(slashIdx + 1) : normalized;
  const dotIdx = filename.lastIndexOf('.');
  const stem = dotIdx > 0 ? filename.slice(0, dotIdx) : filename;
  return `${dir}${stem}${ext}`;
}

export function toMarkdownArchivePath(relativePath: string): string {
  return toOutputArchivePath(relativePath, '.md');
}

function deduplicateArchivePath(
  targetPath: string,
  usedPaths: Set<string>,
): string {
  if (!usedPaths.has(targetPath.toLowerCase())) {
    usedPaths.add(targetPath.toLowerCase());
    return targetPath;
  }

  const slashIdx = targetPath.lastIndexOf('/');
  const dir = slashIdx >= 0 ? targetPath.slice(0, slashIdx + 1) : '';
  const filename = slashIdx >= 0 ? targetPath.slice(slashIdx + 1) : targetPath;
  const dotIdx = filename.lastIndexOf('.');
  const stem = dotIdx > 0 ? filename.slice(0, dotIdx) : filename;
  const ext = dotIdx > 0 ? filename.slice(dotIdx) : '';

  let idx = 2;
  while (true) {
    const candidate = `${dir}${stem}_${idx}${ext}`;
    if (!usedPaths.has(candidate.toLowerCase())) {
      usedPaths.add(candidate.toLowerCase());
      return candidate;
    }
    idx += 1;
  }
}

export async function buildZipArchive(items: BatchItem[]): Promise<Blob> {
  const exportable = items.filter(isExportableItem);
  const { default: JSZip } = await import('jszip');
  const zip = new JSZip();
  const usedPaths = new Set<string>();

  for (const item of exportable) {
    const outExt = item.outputExt ?? '.md';
    const targetPath = deduplicateArchivePath(
      toOutputArchivePath(item.relativePath, outExt),
      usedPaths,
    );
    if (item.outputBase64) {
      zip.file(targetPath, base64ToBytes(item.outputBase64));
    } else {
      zip.file(targetPath, item.markdown);
    }
  }

  return zip.generateAsync({ type: 'blob' });
}
