import { describe, expect, it } from 'vitest';
import { DEFAULT_CONVERT_OPTIONS } from '../src/core/ir';
import type { ConvertResult } from '../src/parsers/registry';
import {
  buildAiBundleMarkdown,
  runBatchConversion,
  type BatchItem,
} from '../src/core/batch';
import { shouldRouteToLocal } from '../src/core/localClient';

describe('Task 4: Batch Queue, AI Bundle, and Hybrid Routing', () => {
  it('test_batch_continues_after_single_file_error', async () => {
    const f1 = new File(['hello world'], 'a.txt', { type: 'text/plain' });
    const f2 = new File(['bad content'], 'b.txt', { type: 'text/plain' });
    const f3 = new File(['good content'], 'c.txt', { type: 'text/plain' });

    const mockConvert = async (
      file: File,
      relativePath: string,
    ): Promise<ConvertResult> => {
      if (file.name === 'b.txt') {
        throw new Error('Simulated parser crash');
      }
      return {
        filename: file.name,
        relativePath,
        status: 'ok',
        markdown: `# ${file.name}\n\nok`,
        beforeTokens: 20,
        afterTokens: 10,
        reductionPct: 50,
      };
    };

    const { items, summary } = await runBatchConversion(
      [
        { file: f1, relativePath: 'docs/a.txt' },
        { file: f2, relativePath: 'docs/b.txt' },
        { file: f3, relativePath: 'docs/c.txt' },
      ],
      DEFAULT_CONVERT_OPTIONS,
      { convertBrowserFn: mockConvert },
    );

    expect(items).toHaveLength(3);
    expect(items[0].status).toBe('ok');
    expect(items[1].status).toBe('error');
    expect(items[1].statusNote).toContain('Simulated parser crash');
    expect(items[2].status).toBe('ok');

    expect(summary.total).toBe(3);
    expect(summary.ok).toBe(2);
    expect(summary.error).toBe(1);
    expect(summary.warning).toBe(0);
  });

  it('test_ai_bundle_format_and_tree', () => {
    const items: BatchItem[] = [
      {
        id: '1',
        filename: 'a.pdf',
        relativePath: 'docs/a.pdf',
        sizeBytes: 1000,
        ext: '.pdf',
        status: 'ok',
        engine: 'browser',
        markdown: '# Document A\n\nContent A',
        beforeTokens: 100,
        afterTokens: 40,
        reductionPct: 60,
      },
      {
        id: '2',
        filename: 'broken.docx',
        relativePath: 'docs/broken.docx',
        sizeBytes: 500,
        ext: '.docx',
        status: 'error',
        statusNote: 'Corrupted archive',
        engine: 'browser',
        markdown: '',
        beforeTokens: 0,
        afterTokens: 0,
        reductionPct: 0,
      },
      {
        id: '3',
        filename: 'b.md',
        relativePath: 'notes/b.md',
        sizeBytes: 200,
        ext: '.md',
        status: 'warning',
        statusNote: 'Partial warning',
        engine: 'browser',
        markdown: '# Note B\n\nPartial text',
        beforeTokens: 50,
        afterTokens: 30,
        reductionPct: 40,
      },
    ];

    const bundle = buildAiBundleMarkdown(items);

    expect(bundle).toContain('docs/');
    expect(bundle).toContain('a.pdf');
    expect(bundle).toContain('notes/');
    expect(bundle).toContain('b.md');
    expect(bundle).toContain('=== FILE: docs/a.pdf ===');
    expect(bundle).toContain('# Document A\n\nContent A');
    expect(bundle).toContain('=== FILE: notes/b.md ===');
    expect(bundle).not.toContain('=== FILE: docs/broken.docx ===');
  });

  it('test_hybrid_routing_rules', () => {
    const fiveMb = 5 * 1024 * 1024;

    expect(shouldRouteToLocal('.pdf', 1024, true)).toBe(true);
    expect(shouldRouteToLocal('.hwp', 1024, true)).toBe(true);
    expect(shouldRouteToLocal('.docx', 1024, true)).toBe(true);
    expect(shouldRouteToLocal('.xlsx', 1024, true)).toBe(true);
    expect(shouldRouteToLocal('.pptx', 1024, true)).toBe(true);
    expect(shouldRouteToLocal('.png', 1024, true)).toBe(true);
    expect(shouldRouteToLocal('.txt', fiveMb, true)).toBe(true);

    expect(shouldRouteToLocal('.txt', 1024, true)).toBe(false);
    expect(shouldRouteToLocal('.csv', fiveMb - 1, true)).toBe(false);

    expect(shouldRouteToLocal('.pdf', fiveMb, false)).toBe(false);
    expect(shouldRouteToLocal('.hwp', 1024, false)).toBe(false);
  });
});
