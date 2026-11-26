import type { ConvertOptions } from './ir';
import type { ConvertResult } from '../parsers/registry';

const LOCAL_PREFERRED_EXTS = new Set([
  '.pdf',
  '.hwp',
  '.hwpx',
  '.docx',
  '.xlsx',
  '.xls',
  '.xlsm',
  '.pptx',
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
  '.tif',
  '.tiff',
  '.bmp',
]);

const LOCAL_SIZE_THRESHOLD_BYTES = 5 * 1024 * 1024;

function normalizeExt(ext: string): string {
  const trimmed = ext.trim().toLowerCase();
  if (!trimmed) return '';
  return trimmed.startsWith('.') ? trimmed : `.${trimmed}`;
}

export function shouldRouteToLocal(
  ext: string,
  sizeBytes: number,
  localConnected: boolean,
): boolean {
  if (!localConnected) return false;
  const normalized = normalizeExt(ext);
  if (LOCAL_PREFERRED_EXTS.has(normalized)) return true;
  return sizeBytes >= LOCAL_SIZE_THRESHOLD_BYTES;
}

export function parseTokenFromHash(): string | null {
  if (typeof window === 'undefined') return null;
  const hash = window.location.hash;
  if (!hash || !hash.includes('token=')) return null;

  const raw = hash.startsWith('#') ? hash.slice(1) : hash;
  const params = new URLSearchParams(raw);
  const token = params.get('token')?.trim() || null;

  if (token) {
    params.delete('token');
    const remaining = params.toString();
    const cleanUrl =
      window.location.pathname +
      window.location.search +
      (remaining ? `#${remaining}` : '');
    window.history.replaceState(null, '', cleanUrl);
  }

  return token;
}

export interface LocalSaveItem {
  relativePath: string;
  markdown: string;
  outputExt?: string;
  outputBase64?: string;
}

export class LocalEngineError extends Error {
  public readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = 'LocalEngineError';
    this.status = status;
  }
}

export class LocalEngineClient {
  private readonly baseUrl: string;
  private token: string;

  constructor(baseUrl = 'http://127.0.0.1:8765', initialToken = '') {
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.token = initialToken;
  }

  setToken(token: string): void {
    this.token = token.trim();
  }

  getToken(): string {
    return this.token;
  }

  private authHeaders(extra?: Record<string, string>): Record<string, string> {
    const headers: Record<string, string> = { ...(extra ?? {}) };
    if (this.token) {
      headers['X-DocSlim-Token'] = this.token;
    }
    return headers;
  }

  async checkHealth(timeoutMs = 1000): Promise<boolean> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(`${this.baseUrl}/api/health`, {
        method: 'GET',
        signal: controller.signal,
      });
      return res.ok;
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
    }
  }

  async convertUpload(
    file: File,
    relativePath: string,
    opts: ConvertOptions,
  ): Promise<ConvertResult> {
    const form = new FormData();
    form.append('file', file, file.name);
    form.append('relativePath', relativePath);
    form.append('options', JSON.stringify(opts));

    const res = await fetch(`${this.baseUrl}/api/convert/upload`, {
      method: 'POST',
      headers: this.authHeaders(),
      body: form,
    });

    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new LocalEngineError(
        text || `Local upload failed (${res.status})`,
        res.status,
      );
    }

    return (await res.json()) as ConvertResult;
  }

  async convertLocalFolder(
    path: string,
    opts: ConvertOptions,
  ): Promise<ConvertResult[]> {
    const res = await fetch(`${this.baseUrl}/api/convert/folder`, {
      method: 'POST',
      headers: this.authHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ path, options: opts }),
    });

    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new LocalEngineError(
        text || `Local folder conversion failed (${res.status})`,
        res.status,
      );
    }

    const data = (await res.json()) as
      | ConvertResult[]
      | { results?: ConvertResult[] };
    return Array.isArray(data) ? data : (data.results ?? []);
  }

  async saveLocal(
    dir: string,
    mode: 'per-file' | 'bundle' | 'zip',
    items: LocalSaveItem[],
  ): Promise<{ savedPaths: string[] }> {
    const res = await fetch(`${this.baseUrl}/api/save`, {
      method: 'POST',
      headers: this.authHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ dir, mode, items }),
    });

    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new LocalEngineError(
        text || `Local save failed (${res.status})`,
        res.status,
      );
    }

    return (await res.json()) as { savedPaths: string[] };
  }

  async pickFolder(): Promise<string | null> {
    const res = await fetch(`${this.baseUrl}/api/pick-folder`, {
      method: 'POST',
      headers: this.authHeaders({ 'Content-Type': 'application/json' }),
    });

    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new LocalEngineError(
        text || `Folder picker failed (${res.status})`,
        res.status,
      );
    }

    const data = (await res.json()) as { path?: string | null };
    return data.path ?? null;
  }
}
