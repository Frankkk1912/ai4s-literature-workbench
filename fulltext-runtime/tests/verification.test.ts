import { describe, expect, it } from 'vitest';
import { doisInExtractedText, textFromPdfItems, verifyPdf } from '../src/verification.js';

function pdfWithText(text: string): string {
  const escaped = text.replace(/[\\()]/g, '\\$&');
  const stream = `BT /F1 12 Tf 20 100 Td (${escaped}) Tj ET`;
  return `%PDF-1.4
1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj
2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj
3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 2000 200] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >> endobj
4 0 obj << /Length ${stream.length} >> stream
${stream}
endstream endobj
5 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> endobj
trailer << /Root 1 0 R >>
%%EOF`;
}

const MINIMAL_PDF = pdfWithText('Hello PDF');

describe('PDF verification', () => {
  it('uses a real PDF parser and refuses a title-only match from becoming automatic', async () => {
    const result = await verifyPdf(new TextEncoder().encode(MINIMAL_PDF), { doi: '10.1000/example', title: 'Hello PDF' });
    expect(result).toMatchObject({ pageCount: 1, doiMatch: false, titleMatch: true, level: 'weak_title' });
  });

  it('rejects an HTML response even when it is non-empty', async () => {
    await expect(verifyPdf(new TextEncoder().encode('<!doctype html><html><body>Sign in</body></html>'.padEnd(300, ' ')), { doi: '10.1000/example', title: 'Example' }))
      .rejects.toMatchObject({ code: 'DOWNLOAD_NOT_PDF' });
  });

  it('treats arXiv:id in the text layer as a strong identifier when the DataCite DOI is absent', async () => {
    const bytes = new TextEncoder().encode(pdfWithText('HoloGene Methods arXiv:2611.20368 preprint'));
    const result = await verifyPdf(bytes, {
      doi: '10.48550/arXiv.2611.20368',
      title: 'HoloGene Methods',
      arxivId: '2611.20368',
    });
    expect(result).toMatchObject({
      titleMatch: true,
      doiMatch: false,
      arxivMatch: true,
      level: 'strong_identifier',
    });
    expect(new TextDecoder().decode(bytes)).not.toContain('10.48550');
  });

  it('also accepts arxiv.org/abs/<id> as the strong identifier', async () => {
    const bytes = new TextEncoder().encode(pdfWithText('HoloGene Methods https://arxiv.org/abs/2611.20368v1'));
    const result = await verifyPdf(bytes, {
      doi: '10.48550/arXiv.2611.20368',
      title: 'HoloGene Methods',
      arxivId: '2611.20368',
    });
    expect(result).toMatchObject({ arxivMatch: true, titleMatch: true, level: 'strong_identifier' });
  });

  it('still rejects a random PDF that only shares a title-like token', async () => {
    const bytes = new TextEncoder().encode(pdfWithText('Unrelated preprint about something else'));
    const result = await verifyPdf(bytes, {
      doi: '10.48550/arXiv.2611.20368',
      title: 'HoloGene Methods',
      arxivId: '2611.20368',
    });
    expect(result).toMatchObject({ arxivMatch: false, titleMatch: false, level: 'mismatch' });
  });
});

describe('DOI and title spacing', () => {
  it('keeps a touching slash attached and still separates real word gaps', () => {
    const run = (str: string, x: number, width: number, eol = false) => ({
      str, width, height: 8, hasEOL: eol, transform: [1, 0, 0, 1, x, 100],
    });
    const text = textFromPdfItems([
      run('https:', 0, 18),
      run('//', 18, 5),
      run('doi.org', 27, 23),
      run('/', 50, 2),
      run('10.3724', 52, 24),
      run('/', 76, 2),
      run('abbs.2026078', 78, 44, true),
      run('SGLT2', 0, 30),
      run('inhibitor', 40, 40),
    ]);
    expect(text).toContain('doi.org/10.3724/abbs.2026078');
    expect(text).not.toContain('10.3724 /');
    expect(text).toContain('SGLT2 inhibitor');
    expect(doisInExtractedText(text)).toContain('10.3724/abbs.2026078');
  });

  it('reads a DOI whose separators were extracted with spaces, and still rejects a different DOI', async () => {
    const title = 'SGLT2 inhibitor dapagliflozin treats heart failure';
    const bytes = new TextEncoder().encode(pdfWithText(
      `https: // doi.org / 10.3724 / abbs.2026078 ${title}`,
    ));
    const matched = await verifyPdf(bytes, { doi: '10.3724/abbs.2026078', title });
    expect(matched).toMatchObject({ doiMatch: true, titleMatch: true, level: 'strong_identifier' });
    const other = await verifyPdf(bytes, { doi: '10.9999/not-this-paper', title: 'A completely different study of widgets' });
    expect(other).toMatchObject({ doiMatch: false, titleMatch: false, level: 'mismatch' });
  });

  it('does not turn a spaced registrant plus the next word into some other paper DOI', () => {
    expect(doisInExtractedText('see 10.1234 / next section for details')).toEqual(['10.1234/next']);
    expect(doisInExtractedText('see 10.1234 / next section for details')).not.toContain('10.1234/nextsection');
    expect(doisInExtractedText('version 10.1000 and then unrelated')).toEqual([]);
  });
});

describe('PDF verification input types', () => {
  it('accepts a Node Buffer, which is what the downloader returns', async () => {
    const bytes = Buffer.from(MINIMAL_PDF, 'latin1');
    const result = await verifyPdf(bytes, { doi: '10.1000/example', title: 'Hello PDF' });
    expect(result).toMatchObject({ pageCount: 1, titleMatch: true, bytes: bytes.byteLength });
    // The caller's bytes stay usable afterwards (hashing, writing the artifact).
    expect(bytes.byteLength).toBe(MINIMAL_PDF.length);
  });
});
