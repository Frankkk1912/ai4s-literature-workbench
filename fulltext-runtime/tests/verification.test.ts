import { describe, expect, it } from 'vitest';
import { verifyPdf } from '../src/verification.js';

function pdfWithText(text: string): string {
  const escaped = text.replace(/[\\()]/g, '\\$&');
  const stream = `BT /F1 12 Tf 20 100 Td (${escaped}) Tj ET`;
  return `%PDF-1.4
1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj
2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj
3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 400 200] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >> endobj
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

describe('PDF verification input types', () => {
  it('accepts a Node Buffer, which is what the downloader returns', async () => {
    const bytes = Buffer.from(MINIMAL_PDF, 'latin1');
    const result = await verifyPdf(bytes, { doi: '10.1000/example', title: 'Hello PDF' });
    expect(result).toMatchObject({ pageCount: 1, titleMatch: true, bytes: bytes.byteLength });
    // The caller's bytes stay usable afterwards (hashing, writing the artifact).
    expect(bytes.byteLength).toBe(MINIMAL_PDF.length);
  });
});
