import JSZip from 'jszip';
import * as XLSX from 'xlsx';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_CONVERT_OPTIONS,
  type HeadingBlock,
  type ParagraphBlock,
  type TableBlock,
} from '../src/core/ir';
import { serializeDocIR } from '../src/core/serializer';
import {
  parseDocx,
  parsePptx,
  parseSpreadsheet,
} from '../src/parsers/officeParsers';
import { parseHwpx, parseHwpV5 } from '../src/parsers/hwpParsers';
import {
  cleanPdfPages,
  parsePdfBrowser,
  reconstructPdfPageLines,
  type PdfTextSpan,
} from '../src/parsers/pdfParser';
import { convertFileInBrowser } from '../src/parsers/registry';

function createEmptyPdfBytes(): ArrayBuffer {
  const minimalPdf =
    '%PDF-1.4\n' +
    '1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n' +
    '2 0 obj<</Type/Pages/Count 1/Kids[3 0 R]>>endobj\n' +
    '3 0 obj<</Type/Page/MediaBox[0 0 612 792]/Parent 2 0 R/Resources<<>>>>endobj\n' +
    'xref\n0 4\n0000000000 65535 f \n0000000009 00000 n \n0000000052 00000 n \n0000000101 00000 n \n' +
    'trailer<</Size 4/Root 1 0 R>>\nstartxref\n178\n%%EOF';
  return new TextEncoder().encode(minimalPdf).buffer;
}

describe('Task 3: Browser Parsers — Office, HWPX/HWP, PDF', () => {
  it('test_docx_track_changes_and_table', async () => {
    const zip = new JSZip();
    zip.file(
      'docProps/core.xml',
      `<?xml version="1.0" encoding="UTF-8"?>
<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/">
  <dc:title>프로젝트 계획서</dc:title>
  <dc:creator>김철수</dc:creator>
</cp:coreProperties>`,
    );
    zip.file(
      'word/document.xml',
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    <w:p>
      <w:pPr><w:pStyle w:val="Heading1"/></w:pPr>
      <w:r><w:t>1. 사업 개요</w:t></w:r>
    </w:p>
    <w:p>
      <w:r><w:t xml:space="preserve">총 예산은 </w:t></w:r>
      <w:del w:id="1" w:author="Editor"><w:r><w:delText>500만원</w:delText></w:r></w:del>
      <w:ins w:id="2" w:author="Editor"><w:r><w:t>750만원</w:t></w:r></w:ins>
      <w:r><w:t xml:space="preserve"> 입니다.</w:t></w:r>
    </w:p>
    <w:tbl>
      <w:tr>
        <w:trPr><w:tblHeader/></w:trPr>
        <w:tc><w:p><w:r><w:t>구분</w:t></w:r></w:p></w:tc>
        <w:tc><w:tcPr><w:gridSpan w:val="2"/></w:tcPr><w:p><w:r><w:t>세부 내역</w:t></w:r></w:p></w:tc>
      </w:tr>
      <w:tr>
        <w:tc><w:tcPr><w:vMerge w:val="restart"/></w:tcPr><w:p><w:r><w:t>인건비</w:t></w:r></w:p></w:tc>
        <w:tc><w:p><w:r><w:t>개발</w:t></w:r></w:p></w:tc>
        <w:tc><w:p><w:r><w:t>500</w:t></w:r></w:p></w:tc>
      </w:tr>
      <w:tr>
        <w:tc><w:tcPr><w:vMerge/></w:tcPr><w:p/></w:tc>
        <w:tc><w:p><w:r><w:t>검증</w:t></w:r></w:p></w:tc>
        <w:tc><w:p><w:r><w:t>250</w:t></w:r></w:p></w:tc>
      </w:tr>
    </w:tbl>
  </w:body>
</w:document>`,
    );

    const buf = await zip.generateAsync({ type: 'arraybuffer' });
    const ir = await parseDocx('plan.docx', buf);

    expect(ir.meta?.title).toBe('프로젝트 계획서');
    expect(ir.meta?.author).toBe('김철수');

    const heading = ir.blocks.find((b) => b.type === 'heading') as HeadingBlock | undefined;
    expect(heading).toEqual({ type: 'heading', level: 1, text: '1. 사업 개요' });

    const para = ir.blocks.find((b) => b.type === 'paragraph') as ParagraphBlock | undefined;
    expect(para?.text).toBe('총 예산은 750만원 입니다.');
    expect(para?.text).not.toContain('500만원');

    const table = ir.blocks.find((b) => b.type === 'table') as TableBlock | undefined;
    expect(table).toBeDefined();
    expect(table?.rows[0][1]).toMatchObject({ text: '세부 내역', colspan: 2 });
    expect(table?.rows[1][0]).toMatchObject({ text: '인건비', rowspan: 2 });
    expect(table?.rows[2].map((c) => c.text)).toEqual(['검증', '250']);

    const serialized = serializeDocIR(ir, DEFAULT_CONVERT_OPTIONS);
    expect(serialized.markdown).toContain('인건비\t개발\t500');
    expect(serialized.markdown).toContain('\t검증\t250');
  });

  it('test_hwpx_sections_and_table', async () => {
    const zip = new JSZip();
    zip.file(
      'Contents/section0.xml',
      `<?xml version="1.0" encoding="UTF-8"?>
<hs:sec xmlns:hs="http://www.hancom.co.kr/hwpml/2011/section" xmlns:hp="http://www.hancom.co.kr/hwpml/2011/paragraph">
  <hp:p>
    <hp:run><hp:t>첫 번째 섹션 본문입니다.</hp:t></hp:run>
  </hp:p>
  <hp:p>
    <hp:run>
      <hp:tbl rowCnt="2" colCnt="2">
        <hp:tr>
          <hp:tc>
            <hp:cellSpan colSpan="2" rowSpan="1"/>
            <hp:subList><hp:p><hp:run><hp:t>통합 헤더</hp:t></hp:run></hp:p></hp:subList>
          </hp:tc>
        </hp:tr>
        <hp:tr>
          <hp:tc>
            <hp:cellSpan colSpan="1" rowSpan="2"/>
            <hp:subList><hp:p><hp:run><hp:t>좌측 병합</hp:t></hp:run></hp:p></hp:subList>
          </hp:tc>
          <hp:tc>
            <hp:cellSpan colSpan="1" rowSpan="1"/>
            <hp:subList><hp:p><hp:run><hp:t>값 A</hp:t></hp:run></hp:p></hp:subList>
          </hp:tc>
        </hp:tr>
        <hp:tr>
          <hp:tc>
            <hp:cellSpan colSpan="1" rowSpan="1"/>
            <hp:subList><hp:p><hp:run><hp:t>값 B</hp:t></hp:run></hp:p></hp:subList>
          </hp:tc>
        </hp:tr>
      </hp:tbl>
    </hp:run>
  </hp:p>
</hs:sec>`,
    );
    zip.file(
      'Contents/section1.xml',
      `<?xml version="1.0" encoding="UTF-8"?>
<hs:sec xmlns:hs="http://www.hancom.co.kr/hwpml/2011/section" xmlns:hp="http://www.hancom.co.kr/hwpml/2011/paragraph">
  <hp:p>
    <hp:run><hp:t>두 번째 섹션 마무리</hp:t></hp:run>
  </hp:p>
</hs:sec>`,
    );

    const buf = await zip.generateAsync({ type: 'arraybuffer' });
    const ir = await parseHwpx('notice.hwpx', buf);

    const paras = ir.blocks.filter((b) => b.type === 'paragraph') as ParagraphBlock[];
    expect(paras.map((p) => p.text)).toEqual([
      '첫 번째 섹션 본문입니다.',
      '두 번째 섹션 마무리',
    ]);

    const table = ir.blocks.find((b) => b.type === 'table') as TableBlock | undefined;
    expect(table).toBeDefined();
    expect(table?.rows[0][0]).toMatchObject({ text: '통합 헤더', colspan: 2 });
    expect(table?.rows[1][0]).toMatchObject({ text: '좌측 병합', rowspan: 2 });
    expect(table?.rows[2][0]).toMatchObject({ text: '값 B' });
  });

  it('test_pptx_slides_and_speaker_notes', async () => {
    const zip = new JSZip();
    zip.file(
      'ppt/slides/slide1.xml',
      `<?xml version="1.0" encoding="UTF-8"?>
<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
  <p:cSld>
    <p:spTree>
      <p:sp>
        <p:nvSpPr><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr>
        <p:txBody>
          <a:p><a:r><a:t>Q1 실적 요약</a:t></a:r></a:p>
        </p:txBody>
      </p:sp>
      <p:sp>
        <p:nvSpPr><p:nvPr/></p:nvSpPr>
        <p:txBody>
          <a:p><a:r><a:t>매출 120% 달성</a:t></a:r></a:p>
        </p:txBody>
      </p:sp>
      <p:graphicFrame>
        <a:graphic><a:graphicData><a:tbl>
          <a:tr>
            <a:tc><a:txBody><a:p><a:r><a:t>팀</a:t></a:r></a:p></a:txBody></a:tc>
            <a:tc><a:txBody><a:p><a:r><a:t>성과</a:t></a:r></a:p></a:txBody></a:tc>
          </a:tr>
          <a:tr>
            <a:tc><a:txBody><a:p><a:r><a:t>AI팀</a:t></a:r></a:p></a:txBody></a:tc>
            <a:tc><a:txBody><a:p><a:r><a:t>120%</a:t></a:r></a:p></a:txBody></a:tc>
          </a:tr>
        </a:tbl></a:graphicData></a:graphic>
      </p:graphicFrame>
    </p:spTree>
  </p:cSld>
</p:sld>`,
    );
    zip.file(
      'ppt/slides/_rels/slide1.xml.rels',
      `<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/notesSlide" Target="../notesSlides/notesSlide1.xml"/>
</Relationships>`,
    );
    zip.file(
      'ppt/notesSlides/notesSlide1.xml',
      `<?xml version="1.0" encoding="UTF-8"?>
<p:notes xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
  <p:cSld>
    <p:spTree>
      <p:sp>
        <p:nvSpPr><p:nvPr><p:ph type="body"/></p:nvPr></p:nvSpPr>
        <p:txBody>
          <a:p><a:r><a:t>발표 시 전년 대비 성장률 강조 필요</a:t></a:r></a:p>
        </p:txBody>
      </p:sp>
      <p:sp>
        <p:nvSpPr><p:nvPr><p:ph type="sldNum"/></p:nvPr></p:nvSpPr>
        <p:txBody>
          <a:p><a:r><a:t>1</a:t></a:r></a:p>
        </p:txBody>
      </p:sp>
    </p:spTree>
  </p:cSld>
</p:notes>`,
    );

    const buf = await zip.generateAsync({ type: 'arraybuffer' });

    const withNotes = await parsePptx('deck.pptx', buf, {
      ...DEFAULT_CONVERT_OPTIONS,
      includeSpeakerNotes: true,
    });
    const withNotesSerialized = serializeDocIR(withNotes, {
      ...DEFAULT_CONVERT_OPTIONS,
      includeSpeakerNotes: true,
    });
    expect(withNotesSerialized.markdown).toContain('Q1 실적 요약');
    expect(withNotesSerialized.markdown).toContain('매출 120% 달성');
    expect(withNotesSerialized.markdown).toContain('AI팀\t120%');
    expect(withNotesSerialized.markdown).toContain('발표 시 전년 대비 성장률 강조 필요');

    const withoutNotes = await parsePptx('deck.pptx', buf, {
      ...DEFAULT_CONVERT_OPTIONS,
      includeSpeakerNotes: false,
    });
    const withoutNotesSerialized = serializeDocIR(withoutNotes, {
      ...DEFAULT_CONVERT_OPTIONS,
      includeSpeakerNotes: false,
    });
    expect(withoutNotesSerialized.markdown).toContain('Q1 실적 요약');
    expect(withoutNotesSerialized.markdown).not.toContain('발표 시 전년 대비 성장률 강조 필요');
    expect(JSON.stringify(withoutNotes.blocks)).not.toContain('발표 시 전년 대비 성장률 강조 필요');
  });

  it('test_xlsx_hidden_sheet_toggle', async () => {
    const wb = XLSX.utils.book_new();
    const visibleWs = XLSX.utils.aoa_to_sheet([
      ['항목', '수량'],
      ['볼트', 100],
      ['숨김행', 999],
    ]);
    visibleWs['!rows'] = [{}, {}, { hidden: true }];
    XLSX.utils.book_append_sheet(wb, visibleWs, 'VisibleSheet');

    const hiddenWs = XLSX.utils.aoa_to_sheet([
      ['SecretKey', 'SecretValue'],
      ['internal', 42],
    ]);
    XLSX.utils.book_append_sheet(wb, hiddenWs, 'HiddenSheet');
    wb.Workbook = {
      Sheets: [
        { name: 'VisibleSheet', Hidden: 0 },
        { name: 'HiddenSheet', Hidden: 1 },
      ],
    };

    const out = XLSX.write(wb, {
      type: 'array',
      bookType: 'xlsx',
      cellStyles: true,
    }) as ArrayBuffer;

    const omittedIr = await parseSpreadsheet('budget.xlsx', out, {
      ...DEFAULT_CONVERT_OPTIONS,
      includeHiddenSheets: false,
    });
    const omittedTables = omittedIr.blocks.filter((b) => b.type === 'table') as TableBlock[];
    expect(omittedTables.map((t) => t.sheetName)).toEqual(['VisibleSheet']);
    expect(JSON.stringify(omittedIr.blocks)).not.toContain('SecretValue');
    expect(JSON.stringify(omittedIr.blocks)).not.toContain('숨김행');

    const includedIr = await parseSpreadsheet('budget.xlsx', out, {
      ...DEFAULT_CONVERT_OPTIONS,
      includeHiddenSheets: true,
    });
    const includedTables = includedIr.blocks.filter((b) => b.type === 'table') as TableBlock[];
    expect(includedTables.map((t) => t.sheetName)).toEqual([
      'VisibleSheet',
      'HiddenSheet',
    ]);
    expect(JSON.stringify(includedIr.blocks)).toContain('SecretValue');
    expect(JSON.stringify(includedIr.blocks)).toContain('숨김행');
  });

  it('test_pdf_noise_cleanup_and_scanned_warning', async () => {
    const page1Spans: PdfTextSpan[] = [
      { str: 'ACME Internal Header', x: 50, y: 760, width: 140, height: 10 },
      { str: '2026.', x: 160, y: 700, width: 35, height: 12 },
      { str: 'Report on', x: 50, y: 700, width: 65, height: 12 },
      { str: 'the', x: 122, y: 700, width: 24, height: 12 },
      { str: 'This paragraph is wrapped', x: 50, y: 660, width: 180, height: 12 },
      { str: 'across multiple lines cleanly.', x: 50, y: 644, width: 190, height: 12 },
      { str: '1', x: 300, y: 30, width: 8, height: 10 },
    ];
    const page1Lines = reconstructPdfPageLines(page1Spans);
    expect(page1Lines[0]).toBe('ACME Internal Header');
    expect(page1Lines[1]).toBe('Report on the 2026.');

    const pages = [
      page1Lines,
      [
        'ACME Internal Header',
        'Second page starts with a wrapped',
        'sentence that continues.',
        '- 2 -',
        'Confidential Footer',
      ],
      [
        'ACME Internal Header',
        'Third page final conclusion.',
        'Page 3 of 3',
        'Confidential Footer',
      ],
    ];

    const cleaned = cleanPdfPages(pages, true);
    const joined = cleaned.flat().join('\n');
    expect(joined).not.toContain('ACME Internal Header');
    expect(joined).not.toContain('Confidential Footer');
    expect(joined).not.toContain('- 2 -');
    expect(joined).not.toContain('Page 3 of 3');
    expect(joined).not.toMatch(/^\s*1\s*$/m);
    expect(joined).toContain('This paragraph is wrapped across multiple lines cleanly.');
    expect(joined).toContain('Second page starts with a wrapped sentence that continues.');

    const rawPreserved = cleanPdfPages(pages, false).flat().join('\n');
    expect(rawPreserved).toContain('ACME Internal Header');
    expect(rawPreserved).toContain('Page 3 of 3');

    const emptyPdfBuf = createEmptyPdfBytes();
    const pdfRes = await parsePdfBrowser('scan.pdf', emptyPdfBuf, DEFAULT_CONVERT_OPTIONS);
    expect(pdfRes.warning).toBe(
      '스캔본(텍스트 없음) — 로컬 엔진 연결 시 한국어 OCR 지원',
    );
  });

  it('routes Office, HWPX, HWP, and PDF via registry.ts', async () => {
    const zip = new JSZip();
    zip.file(
      'Contents/section0.xml',
      `<?xml version="1.0"?><hs:sec xmlns:hs="http://www.hancom.co.kr/hwpml/2011/section" xmlns:hp="http://www.hancom.co.kr/hwpml/2011/paragraph"><hp:p><hp:run><hp:t>레지스트리 테스트</hp:t></hp:run></hp:p></hs:sec>`,
    );
    const hwpxBuf = await zip.generateAsync({ type: 'arraybuffer' });
    const hwpxFile = new File([hwpxBuf], 'doc.hwpx');
    const hwpxRes = await convertFileInBrowser(hwpxFile, 'doc.hwpx', DEFAULT_CONVERT_OPTIONS);
    expect(hwpxRes.status).toBe('ok');
    expect(hwpxRes.markdown).toContain('레지스트리 테스트');

    const pdfFile = new File([createEmptyPdfBytes()], 'scan.pdf', { type: 'application/pdf' });
    const pdfRes = await convertFileInBrowser(pdfFile, 'scan.pdf', DEFAULT_CONVERT_OPTIONS);
    expect(pdfRes.status).toBe('warning');
    expect(pdfRes.statusNote).toBe(
      '스캔본(텍스트 없음) — 로컬 엔진 연결 시 한국어 OCR 지원',
    );
  });

  it('extracts best-effort HWP v5 preview text and marks recommendLocal=true', async () => {
    const cfb = XLSX.CFB.utils.cfb_new();
    const headerBytes = new Uint8Array(256);
    headerBytes.set(new TextEncoder().encode('HWP Document File'), 0);
    XLSX.CFB.utils.cfb_add(cfb, 'FileHeader', headerBytes);
    const prvStr = '한글 HWP v5 미리보기 텍스트';
    const prvBytes = new Uint8Array(prvStr.length * 2);
    for (let i = 0; i < prvStr.length; i++) {
      const code = prvStr.charCodeAt(i);
      prvBytes[i * 2] = code & 0xff;
      prvBytes[i * 2 + 1] = code >> 8;
    }
    XLSX.CFB.utils.cfb_add(cfb, 'PrvText', prvBytes);
    const hwpBytes = XLSX.CFB.write(cfb, { type: 'array' }) as Uint8Array;
    const hwpBuf = new Uint8Array(hwpBytes).buffer;

    const result = await parseHwpV5('legacy.hwp', hwpBuf);
    expect(result.recommendLocal).toBe(true);
    expect(JSON.stringify(result.ir.blocks)).toContain('한글 HWP v5 미리보기 텍스트');
  });

  it('preserves presentation.xml slide order and spreadsheet evaluated formula values', async () => {
    const zip = new JSZip();
    zip.file(
      'ppt/presentation.xml',
      `<?xml version="1.0" encoding="UTF-8"?>
<p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <p:sldIdLst>
    <p:sldId id="256" r:id="rId2"/>
    <p:sldId id="257" r:id="rId1"/>
  </p:sldIdLst>
</p:presentation>`,
    );
    zip.file(
      'ppt/_rels/presentation.xml.rels',
      `<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide2.xml"/>
</Relationships>`,
    );
    zip.file(
      'ppt/slides/slide1.xml',
      `<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>SecondInOrder</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>`,
    );
    zip.file(
      'ppt/slides/slide2.xml',
      `<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>FirstInOrder</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>`,
    );
    const pptBuf = await zip.generateAsync({ type: 'arraybuffer' });
    const pptIr = await parsePptx('ordered.pptx', pptBuf, DEFAULT_CONVERT_OPTIONS);
    const pptJson = JSON.stringify(pptIr.blocks);
    expect(pptJson.indexOf('FirstInOrder')).toBeGreaterThan(-1);
    expect(pptJson.indexOf('SecondInOrder')).toBeGreaterThan(
      pptJson.indexOf('FirstInOrder'),
    );

    const wb = XLSX.utils.book_new();
    const ws = XLSX.utils.aoa_to_sheet([['Item', 'Total']]);
    ws['A2'] = { t: 's', v: 'Sum' };
    ws['B2'] = { t: 'n', f: '10+20', v: 30, w: '30' };
    ws['!ref'] = 'A1:B2';
    XLSX.utils.book_append_sheet(wb, ws, 'Calc');
    const odsBuf = XLSX.write(wb, { type: 'array', bookType: 'ods' }) as ArrayBuffer;
    const odsFile = new File([odsBuf], 'calc.ods');
    const odsRes = await convertFileInBrowser(odsFile, 'calc.ods', DEFAULT_CONVERT_OPTIONS);
    expect(odsRes.status).toBe('ok');
    expect(odsRes.markdown).toContain('Sum\t30');
    expect(odsRes.markdown).not.toContain('10+20');
  });
});
