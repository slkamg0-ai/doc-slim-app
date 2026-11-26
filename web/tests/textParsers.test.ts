import JSZip from 'jszip';
import { describe, expect, it } from 'vitest';
import { DEFAULT_CONVERT_OPTIONS, type TableBlock } from '../src/core/ir';
import { parseTextLike } from '../src/parsers/textParsers';
import { parseEml, parseEpub, parseRtf } from '../src/parsers/richTextParsers';
import { convertFileInBrowser, isIgnoredPath } from '../src/parsers/registry';

function encodeBase64Bytes(bytes: Uint8Array): string {
  let binary = '';
  for (const b of bytes) {
    binary += String.fromCharCode(b);
  }
  return btoa(binary);
}

describe('Task 2: Browser Parsers — Text, Structured Data, Web, Email, EPUB, RTF', () => {
  it('test_csv_to_table_ir', () => {
    const csv = [
      'name,amount,note',
      '"a, b",100,"quote ""here"""',
      'item2,250,ok',
    ].join('\n');

    const ir = parseTextLike('budget.csv', '.csv', csv);

    expect(ir.blocks).toHaveLength(1);
    const block = ir.blocks[0] as TableBlock;
    expect(block.type).toBe('table');
    expect(block.rows).toHaveLength(3);
    expect(block.rows[0].map((c) => c.text)).toEqual(['name', 'amount', 'note']);
    expect(block.rows[1].map((c) => c.text)).toEqual(['a, b', '100', 'quote "here"']);
    expect(block.rows[2].map((c) => c.text)).toEqual(['item2', '250', 'ok']);
  });

  it('test_html_strips_script_style_and_keeps_table', () => {
    const html = `<!doctype html>
<html>
  <head>
    <title>공사 보고서</title>
    <style>body { color: red; } .hidden { display: none; }</style>
    <script>const secret = "do not leak"; console.log(1 < 2);</script>
  </head>
  <body>
    <h1>현장 점검 요약</h1>
    <p>총 공사비 <strong>1,500만원</strong> 집행 완료</p>
    <table>
      <thead>
        <tr><th>구분</th><th>금액</th></tr>
      </thead>
      <tbody>
        <tr><td>자재비</td><td>1,000만원</td></tr>
        <tr><td>인건비</td><td>500만원</td></tr>
      </tbody>
    </table>
    <script>alert("noise");</script>
  </body>
</html>`;

    const ir = parseTextLike('report.html', '.html', html);

    expect(ir.meta?.title).toBe('공사 보고서');
    const heading = ir.blocks.find((b) => b.type === 'heading');
    expect(heading).toEqual({
      type: 'heading',
      level: 1,
      text: '현장 점검 요약',
    });

    const table = ir.blocks.find((b) => b.type === 'table') as TableBlock | undefined;
    expect(table).toBeDefined();
    expect(table?.rows.map((r) => r.map((c) => c.text))).toEqual([
      ['구분', '금액'],
      ['자재비', '1,000만원'],
      ['인건비', '500만원'],
    ]);

    const serializedText = JSON.stringify(ir.blocks);
    expect(serializedText).not.toContain('do not leak');
    expect(serializedText).not.toContain('color: red');
    expect(serializedText).not.toContain('alert');
  });

  it('test_eml_extracts_headers_body_and_attachment_names_only', () => {
    // "한글 제목" in UTF-8 base64: 7ZWc6riAIOygnOuqqQ==
    // Attachment binary payload should NOT appear in blocks or meta.
    const fakePdfBinaryBase64 = 'JVBERi0xLjQKJVBERl9CSU5BUllfUEFZTE9BRF9TRUNSRVRfMTIzNDU=';
    const eml = [
      'From: "홍길동" <hong@example.com>',
      'Subject: =?UTF-8?B?7ZWc6riAIOygnOuqqQ==?= - Q1 Report',
      'Date: Tue, 26 Nov 2026 09:30:00 +0900',
      'MIME-Version: 1.0',
      'Content-Type: multipart/mixed; boundary="BOUNDARY_01"',
      '',
      '--BOUNDARY_01',
      'Content-Type: text/plain; charset="utf-8"',
      'Content-Transfer-Encoding: base64',
      '',
      // "안녕하세요.\n예산 500만원 확인 바랍니다." in UTF-8 base64
      encodeBase64Bytes(new TextEncoder().encode('안녕하세요.\n예산 500만원 확인 바랍니다.')),
      '--BOUNDARY_01',
      'Content-Type: application/pdf; name="budget_2026.pdf"',
      'Content-Disposition: attachment; filename="budget_2026.pdf"',
      'Content-Transfer-Encoding: base64',
      '',
      fakePdfBinaryBase64,
      '--BOUNDARY_01--',
    ].join('\r\n');

    const ir = parseEml('notice.eml', eml);

    expect(ir.meta?.subject).toBe('한글 제목 - Q1 Report');
    expect(ir.meta?.from).toContain('hong@example.com');
    expect(ir.meta?.date).toBe('Tue, 26 Nov 2026 09:30:00 +0900');
    expect(String(ir.meta?.attachments)).toContain('budget_2026.pdf');

    const joined = JSON.stringify(ir);
    expect(joined).toContain('안녕하세요.');
    expect(joined).toContain('예산 500만원 확인 바랍니다.');
    expect(joined).not.toContain('JVBERl9CSU5BUllfUEFZTE9BRF9TRUNSRVRfMTIzNDU');
    expect(joined).not.toContain('%PDF_BINARY_PAYLOAD_SECRET_12345');
  });

  it('decodes multipart/alternative, quoted-printable, and EUC-KR in EML', () => {
    // EUC-KR bytes for "한글": 0xC7 0xD1 0xB1 0xDB -> x9Gx2w==
    const eucKrSubjectB64 = encodeBase64Bytes(new Uint8Array([0xc7, 0xd1, 0xb1, 0xdb]));
    const eml = [
      'From: sender@example.kr',
      `Subject: =?euc-kr?B?${eucKrSubjectB64}?=`,
      'Date: Wed, 27 Nov 2026 10:00:00 +0900',
      'MIME-Version: 1.0',
      'Content-Type: multipart/alternative; boundary="ALT_B"',
      '',
      '--ALT_B',
      'Content-Type: text/plain; charset="euc-kr"',
      'Content-Transfer-Encoding: quoted-printable',
      '',
      '=C7=D1=B1=DB =C5=D7=BD=BA=C6=AE',
      '--ALT_B',
      'Content-Type: text/html; charset="utf-8"',
      'Content-Transfer-Encoding: 8bit',
      '',
      '<html><body><p>한글 테스트</p><table><tr><th>항목</th><th>값</th></tr><tr><td>A</td><td>10</td></tr></table></body></html>',
      '--ALT_B--',
    ].join('\r\n');

    const ir = parseEml('euckr.eml', eml);
    expect(ir.meta?.subject).toBe('한글');
    const table = ir.blocks.find((b) => b.type === 'table') as TableBlock | undefined;
    expect(table).toBeDefined();
    expect(table?.rows[1].map((c) => c.text)).toEqual(['A', '10']);

    const plainQpEml = [
      'From: sender@example.kr',
      'Subject: Plain QP',
      'Content-Type: text/plain; charset="euc-kr"',
      'Content-Transfer-Encoding: quoted-printable',
      '',
      '=C7=D1=B1=DB =C5=D7=BD=BA=C6=AE',
    ].join('\r\n');
    const plainIr = parseEml('plain-euckr.eml', plainQpEml);
    expect(JSON.stringify(plainIr.blocks)).toContain('한글 테스트');
  });

  it('test_rtf_decodes_korean_and_strips_control_words', () => {
    // \ansicpg949 with \'b0\'a1 (\xB0\xA1 = '가' in CP949/EUC-KR), \'b3\'aa ('나'), and \u45796? ('다')
    const rtf = String.raw`{\rtf1\ansi\ansicpg949\deff0{\fonttbl{\f0\fnil\fcharset129 Malgun Gothic;}}{\colortbl;\red0\green0\blue0;}{\*\generator Msftedit 5.41;}\viewkind4\uc1\pard\f0\fs20 \'b0\'a1\'b3\'aa\u45796? 100\par 두번째 줄\par}`;

    const ir = parseRtf('sample.rtf', rtf);

    const text = ir.blocks.map((b) => ('text' in b ? b.text : '')).join('\n');
    expect(text).toContain('가나다 100');
    expect(text).toContain('두번째 줄');
    expect(text).not.toContain('Malgun Gothic');
    expect(text).not.toContain('Msftedit');
    expect(text).not.toContain('\\par');
  });

  it('test_ignored_paths', () => {
    expect(isIgnoredPath('~$report.hwpx')).toBe(true);
    expect(isIgnoredPath('docs/~$draft.docx')).toBe(true);
    expect(isIgnoredPath('.git/config')).toBe(true);
    expect(isIgnoredPath('repo/.git/HEAD')).toBe(true);
    expect(isIgnoredPath('node_modules/a.js')).toBe(true);
    expect(isIgnoredPath('web/node_modules/pkg/index.js')).toBe(true);
    expect(isIgnoredPath('.DS_Store')).toBe(true);
    expect(isIgnoredPath('nested/Thumbs.db')).toBe(true);

    expect(isIgnoredPath('docs/report.hwpx')).toBe(false);
    expect(isIgnoredPath('src/gitHelper.ts')).toBe(false);
  });

  it('parses EPUB in spine order via lazy-loaded jszip', async () => {
    const zip = new JSZip();
    zip.file(
      'META-INF/container.xml',
      `<?xml version="1.0"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>
  </rootfiles>
</container>`,
    );
    zip.file(
      'OEBPS/content.opf',
      `<?xml version="1.0" encoding="utf-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:title>테스트 전자책</dc:title>
    <dc:creator>작성자A</dc:creator>
  </metadata>
  <manifest>
    <item id="ch2" href="chapters/ch2.xhtml" media-type="application/xhtml+xml"/>
    <item id="ch1" href="chapters/ch1.xhtml" media-type="application/xhtml+xml"/>
  </manifest>
  <spine>
    <itemref idref="ch1"/>
    <itemref idref="ch2"/>
  </spine>
</package>`,
    );
    zip.file(
      'OEBPS/chapters/ch1.xhtml',
      '<html><body><h1>1장 시작</h1><p>첫 번째 장 내용</p></body></html>',
    );
    zip.file(
      'OEBPS/chapters/ch2.xhtml',
      '<html><body><h1>2장 전개</h1><p>두 번째 장 내용</p></body></html>',
    );

    const buf = await zip.generateAsync({ type: 'arraybuffer' });
    const ir = await parseEpub('book.epub', buf);

    expect(ir.meta?.title).toBe('테스트 전자책');
    expect(ir.meta?.author).toBe('작성자A');
    const serialized = JSON.stringify(ir.blocks);
    const idx1 = serialized.indexOf('1장 시작');
    const idx2 = serialized.indexOf('2장 전개');
    expect(idx1).toBeGreaterThan(-1);
    expect(idx2).toBeGreaterThan(idx1);
  });

  it('parses structured data (json, jsonl, yaml, md) and routes convertFileInBrowser', async () => {
    const jsonIr = parseTextLike(
      'items.json',
      '.json',
      JSON.stringify([
        { id: 1, name: 'A' },
        { id: 2, name: 'B' },
      ]),
    );
    expect(jsonIr.blocks[0].type).toBe('table');

    const mdIr = parseTextLike(
      'doc.md',
      '.md',
      '# Title\n\n| col1 | col2 |\n| --- | --- |\n| x | 10 |\n',
    );
    expect(mdIr.blocks[0]).toEqual({ type: 'heading', level: 1, text: 'Title' });
    expect(mdIr.blocks[1].type).toBe('table');

    const yamlIr = parseTextLike('cfg.yaml', '.yaml', 'name: doc-slim\nversion: 1\n');
    expect(yamlIr.blocks[0].type).toBe('code');

    const csvFile = new File(['k,v\nalpha,10\nbeta,20\n'], 'data.csv', { type: 'text/csv' });
    const okRes = await convertFileInBrowser(csvFile, 'sub/data.csv', DEFAULT_CONVERT_OPTIONS);
    expect(okRes.status).toBe('ok');
    expect(okRes.relativePath).toBe('sub/data.csv');
    expect(okRes.markdown).toContain('alpha\t10');
    expect(okRes.beforeTokens).toBeGreaterThan(0);

    const badEpub = new File([new Uint8Array([1, 2, 3, 4])], 'broken.epub');
    const errRes = await convertFileInBrowser(badEpub, 'broken.epub', DEFAULT_CONVERT_OPTIONS);
    expect(errRes.status).toBe('error');
    expect(errRes.statusNote).toBeTruthy();
  });

  it('does not treat inline triple-backticks at start of line as a code fence', () => {
    const md = [
      '# Setup',
      '',
      '```npm install``` runs the setup',
      '',
      '## Next Heading',
      '',
      '| col | val |',
      '| --- | --- |',
      '| k | 1 |',
    ].join('\n');

    const ir = parseTextLike('readme.md', '.md', md);
    expect(ir.blocks.some((b) => b.type === 'heading' && b.level === 2 && b.text === 'Next Heading')).toBe(true);
    expect(ir.blocks.some((b) => b.type === 'table')).toBe(true);
    expect(ir.blocks.some((b) => b.type === 'code')).toBe(false);
  });

  it('routes .env dotfile through text parser in convertFileInBrowser', async () => {
    const envFile = new File(['API_PORT=8080\nAPP_NAME=doc-slim\n'], '.env', { type: 'text/plain' });
    const res = await convertFileInBrowser(envFile, '.env', DEFAULT_CONVERT_OPTIONS);

    expect(res.status).toBe('ok');
    expect(res.markdown).toContain('API_PORT=8080');
    expect(res.markdown).toContain('APP_NAME=doc-slim');
  });
});
