import { describe, expect, it } from 'vitest';
import type { ConvertOptions, DocIR } from '../src/core/ir';
import { serializeDocIR } from '../src/core/serializer';
import { estimateTokens } from '../src/core/tokens';

const baseOptions: ConvertOptions = {
  tableFormat: 'tsv',
  cleanPdfNoise: true,
  removeEmptyRows: true,
  includeMeta: false,
  includeHiddenSheets: false,
  includeSpeakerNotes: true,
};

describe('DocSlim Serializer & IR Contract', () => {
  it('test_tsv_merged_cells_and_newlines', () => {
    const ir: DocIR = {
      blocks: [
        {
          type: 'table',
          rows: [
            [{ text: '구분', colspan: 2, isHeader: true }, { text: '비고', isHeader: true }],
            [{ text: '토목\n공사\tA', rowspan: 2 }, { text: '착공' }, { text: '정상' }],
            [{ text: '준공' }, { text: '예정' }],
            [{ text: '   ' }, { text: '\n\t' }, { text: '' }],
          ],
        },
      ],
    };

    const result = serializeDocIR(ir, { ...baseOptions, tableFormat: 'tsv' });

    expect(result.markdown).toBe(
      [
        '```tsv',
        '구분\t\t비고',
        '토목 공사 A\t착공\t정상',
        '\t준공\t예정',
        '```',
      ].join('\n'),
    );
  });

  it('test_toon_uniform_and_irregular_fallback', () => {
    const uniformIr: DocIR = {
      blocks: [
        {
          type: 'table',
          hasHeader: true,
          rows: [
            [{ text: '항목', isHeader: true }, { text: '금액', isHeader: true }],
            [{ text: '인건비' }, { text: '1000000' }],
            [{ text: '재료비' }, { text: '500000' }],
          ],
        },
      ],
    };

    const uniformResult = serializeDocIR(uniformIr, {
      ...baseOptions,
      tableFormat: 'toon',
    });

    expect(uniformResult.markdown).toBe(
      [
        'table[2]{항목,금액}:',
        '  인건비,1000000',
        '  재료비,500000',
      ].join('\n'),
    );

    const irregularIr: DocIR = {
      blocks: [
        {
          type: 'table',
          rows: [
            [{ text: '구분', colspan: 2, isHeader: true }, { text: '금액', isHeader: true }],
            [{ text: '1부' }, { text: '인건비' }, { text: '1000000' }],
            [{ text: '2부' }, { text: '재료비' }, { text: '500000' }],
          ],
        },
      ],
    };

    const fallbackResult = serializeDocIR(irregularIr, {
      ...baseOptions,
      tableFormat: 'toon',
    });

    expect(fallbackResult.markdown).toContain('```tsv');
    expect(fallbackResult.markdown).not.toContain('table[');
    expect(fallbackResult.markdown).toContain('구분\t\t금액');
  });

  it('falls back from TOON to TSV for headerless or uneven tables', () => {
    const headerlessIr: DocIR = {
      blocks: [
        {
          type: 'table',
          hasHeader: false,
          rows: [
            [{ text: 'A' }, { text: '1' }],
            [{ text: 'B' }, { text: '2' }],
          ],
        },
      ],
    };

    const res = serializeDocIR(headerlessIr, { ...baseOptions, tableFormat: 'toon' });
    expect(res.markdown).toContain('```tsv');
    expect(res.markdown).not.toContain('table[');

    const unevenIr: DocIR = {
      blocks: [
        {
          type: 'table',
          hasHeader: true,
          rows: [
            [{ text: '항목', isHeader: true }, { text: '금액', isHeader: true }, { text: '비고', isHeader: true }],
            [{ text: '인건비' }, { text: '1000000' }],
          ],
        },
      ],
    };

    const unevenRes = serializeDocIR(unevenIr, { ...baseOptions, tableFormat: 'toon' });
    expect(unevenRes.markdown).toBe(
      ['```tsv', '항목\t금액\t비고', '인건비\t1000000\t', '```'].join('\n'),
    );
  });

  it('falls back from TOON to TSV verbatim when headers contain commas or braces', () => {
    const ir: DocIR = {
      blocks: [
        {
          type: 'table',
          hasHeader: true,
          rows: [
            [{ text: '항목', isHeader: true }, { text: '금액(원, VAT별도)', isHeader: true }],
            [{ text: '인건비' }, { text: '1000000' }],
          ],
        },
      ],
    };

    const res = serializeDocIR(ir, { ...baseOptions, tableFormat: 'toon' });
    expect(res.markdown).toBe(
      ['```tsv', '항목\t금액(원, VAT별도)', '인건비\t1000000', '```'].join('\n'),
    );
    expect(res.markdown).not.toContain('table[');
    expect(res.markdown).not.toContain('금액(원_ VAT별도)');
  });

  it('test_token_reduction_metrics', () => {
    const ir: DocIR = {
      blocks: [
        { type: 'heading', level: 1, text: '사업 예산 보고서' },
        {
          type: 'paragraph',
          text: '====================\n\n\n\n세부 내역은 아래와 같습니다.\n\n\n\n--------------------',
        },
        {
          type: 'table',
          hasHeader: true,
          rows: [
            [{ text: '항목', isHeader: true }, { text: '금액', isHeader: true }, { text: '비고', isHeader: true }],
            [{ text: '인건비' }, { text: '1,000,000원' }, { text: '확정' }],
            [{ text: '운영비' }, { text: '250,000원' }, { text: '예정' }],
            [{ text: '' }, { text: '' }, { text: '' }],
          ],
        },
      ],
    };

    const tsvResult = serializeDocIR(ir, { ...baseOptions, tableFormat: 'tsv' });
    expect(tsvResult.beforeTokens).toBeGreaterThanOrEqual(tsvResult.afterTokens);
    expect(tsvResult.reductionPct).toBeGreaterThan(0);
    expect(tsvResult.reductionPct).toBeLessThanOrEqual(100);

    const toonResult = serializeDocIR(ir, { ...baseOptions, tableFormat: 'toon' });
    expect(toonResult.beforeTokens).toBeGreaterThanOrEqual(toonResult.afterTokens);
    expect(toonResult.reductionPct).toBeGreaterThanOrEqual(0);
    expect(toonResult.reductionPct).toBeLessThanOrEqual(100);
  });

  it('strips completely empty columns when removeEmptyRows is true and preserves when false', () => {
    const ir: DocIR = {
      blocks: [
        {
          type: 'table',
          rows: [
            [{ text: '이름' }, { text: '' }, { text: '점수' }],
            [{ text: '철수' }, { text: '  ' }, { text: '95' }],
          ],
        },
      ],
    };

    const cleaned = serializeDocIR(ir, { ...baseOptions, removeEmptyRows: true });
    expect(cleaned.markdown).toBe(['```tsv', '이름\t점수', '철수\t95', '```'].join('\n'));

    const uncleaned = serializeDocIR(ir, { ...baseOptions, removeEmptyRows: false });
    expect(uncleaned.markdown).toBe(['```tsv', '이름\t\t점수', '철수\t\t95', '```'].join('\n'));
  });

  it('supports markdown table format, YAML frontmatter, and hidden/speaker note filters', () => {
    const ir: DocIR = {
      meta: {
        title: '분기 실적',
        fileName: 'report.xlsx',
        sheetCount: 2,
      },
      blocks: [
        {
          type: 'table',
          sheetName: '요약',
          rows: [
            [{ text: '분기' }, { text: '매출' }],
            [{ text: 'Q1' }, { text: '100|200' }],
          ],
        },
        {
          type: 'table',
          sheetName: '숨김시트',
          isHidden: true,
          rows: [
            [{ text: '내부' }],
            [{ text: '비밀' }],
          ],
        },
        {
          type: 'paragraph',
          text: '발표자 메모: 강조해서 설명할 것',
          isSpeakerNote: true,
        },
      ],
    };

    const res = serializeDocIR(ir, {
      ...baseOptions,
      tableFormat: 'markdown',
      includeMeta: true,
      includeHiddenSheets: false,
      includeSpeakerNotes: false,
    });

    expect(res.markdown).toContain('---\ntitle: 분기 실적\nfileName: report.xlsx\nsheetCount: 2\n---');
    expect(res.markdown).toContain('| 분기 | 매출 |\n| --- | --- |\n| Q1 | 100\\|200 |');
    expect(res.markdown).not.toContain('숨김시트');
    expect(res.markdown).not.toContain('발표자 메모');
  });

  it('estimates tokens deterministically for Hangul, English, numbers, and empty text', () => {
    expect(estimateTokens('')).toBe(0);
    expect(estimateTokens('안녕하세요')).toBe(Math.ceil(5 * 1.1));
    expect(estimateTokens('Hello world')).toBeGreaterThan(0);
    expect(estimateTokens('| col1 | col2 |\n| --- | --- |')).toBeGreaterThan(
      estimateTokens('col1\tcol2'),
    );
  });
});
