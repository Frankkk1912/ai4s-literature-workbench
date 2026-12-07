import { describe, expect, it } from 'vitest';
import { OaAdapter } from '../src/providers/oa.js';
import { verifyPdf } from '../src/verification.js';
import type { FetchRecord } from '../src/domain.js';

/**
 * PMC retrieval after PMC's website started answering non-browser clients
 * with a "preparing to download" HTML page. All HTTP here is a fake fetch.
 */
const BUCKET = 'pmc-oa-opendata.s3.amazonaws.com';
const MINIMAL_PDF = `%PDF-1.4
1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj
2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj
3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >> endobj
4 0 obj << /Length 41 >> stream
BT /F1 24 Tf 20 100 Td (Hello PDF) Tj ET
endstream endobj
5 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> endobj
trailer << /Root 1 0 R >>
%%EOF`;
const INTERSTITIAL = '<!DOCTYPE html><html><head><title>Preparing to download ...</title></head><body><p>Preparing to download ...</p><script src="/static/pow.js"></script></body></html>';

const json = (value: unknown) => new Response(JSON.stringify(value), { status: 200, headers: { 'content-type': 'application/json' } });
const listing = (...prefixes: string[]) => new Response(
  `<?xml version="1.0" encoding="UTF-8"?><ListBucketResult><Name>pmc-oa-opendata</Name>${prefixes.map((p) => `<CommonPrefixes><Prefix>${p}</Prefix></CommonPrefixes>`).join('')}</ListBucketResult>`,
  { status: 200, headers: { 'content-type': 'application/xml' } },
);

function harness(routes: Record<string, (url: URL) => Response>) {
  const requests: string[] = [];
  const adapter = new OaAdapter({
    timeoutMs: 5000,
    maxBytes: 1024 * 1024,
    rateLimit: { minIntervalMs: 0, hourlyCapPerHost: 500, dailyCapPerHost: 5_000, hourlyCapTotal: 5_000, dailyCapTotal: 50_000 },
    lookupImpl: async () => [{ address: '93.184.216.34' }],
    fetchImpl: async (input: URL) => {
      requests.push(input.toString());
      const handler = routes[input.hostname];
      return handler ? handler(input) : new Response('not found', { status: 404 });
    },
    now: () => 1_000_000,
    sleep: async () => {},
  });
  return { adapter, requests };
}

const record: FetchRecord = {
  evidenceId: 'doi:10.1000/example', zoteroItemKey: 'ABCD1234', doi: '10.1000/example',
  title: 'Example article', itemType: 'journalArticle', candidateUrls: [],
};
const europePmc = () => json({ resultList: { result: [{ pmcid: 'PMC123456' }] } });
const WEBSITE = 'https://pmc.ncbi.nlm.nih.gov/articles/PMC123456/pdf/';

describe('PMC via the PMC cloud bucket', () => {
  it('uses the newest version PDF from the bucket first and keeps the website URL as a fallback', async () => {
    const h = harness({
      'www.ebi.ac.uk': europePmc,
      [BUCKET]: (url) => {
        if (url.pathname === '/' && url.searchParams.get('prefix') === 'PMC123456.') return listing('PMC123456.1/', 'PMC123456.2/');
        if (url.pathname === '/metadata/PMC123456.2.json') {
          return json({ pmcid: 'PMC123456', version: 2, is_manuscript: false, is_retracted: false,
            pdf_url: 's3://pmc-oa-opendata/PMC123456.2/PMC123456.2.pdf?md5=abc' });
        }
        return new Response('not found', { status: 404 });
      },
    });
    const candidates = await h.adapter.resolveCandidates(record);
    expect(candidates.map((c) => [c.provider, c.url, c.documentVersion])).toEqual([
      ['pmc', `https://${BUCKET}/PMC123456.2/PMC123456.2.pdf`, 'version_of_record'],
      ['pmc', WEBSITE, 'unknown'],
    ]);
  });

  it('labels an author manuscript as an accepted manuscript', async () => {
    const h = harness({
      'www.ebi.ac.uk': europePmc,
      [BUCKET]: (url) => url.pathname === '/' ? listing('PMC123456.1/')
        : json({ is_manuscript: true, pdf_url: 's3://pmc-oa-opendata/PMC123456.1/PMC123456.1.pdf?md5=abc' }),
    });
    const [first] = await h.adapter.resolveCandidates(record);
    expect(first).toMatchObject({ url: `https://${BUCKET}/PMC123456.1/PMC123456.1.pdf`, documentVersion: 'accepted_manuscript' });
  });

  it('falls back to the website URL when the license gives no PDF, the article is retracted, or the bucket is unreachable', async () => {
    for (const bucket of [
      (url: URL) => url.pathname === '/' ? listing('PMC123456.1/') : json({ license_code: 'TDM', xml_url: 's3://pmc-oa-opendata/PMC123456.1/PMC123456.1.xml' }),
      (url: URL) => url.pathname === '/' ? listing('PMC123456.1/') : json({ is_retracted: true, pdf_url: 's3://pmc-oa-opendata/PMC123456.1/PMC123456.1.pdf' }),
      () => listing(),
      () => new Response('down', { status: 503 }),
    ]) {
      const h = harness({ 'www.ebi.ac.uk': europePmc, [BUCKET]: bucket });
      const candidates = await h.adapter.resolveCandidates(record);
      expect(candidates.map((c) => c.url)).toEqual([WEBSITE]);
    }
  });

  it('ignores a pdf_url outside the article version prefix or outside the bucket', async () => {
    for (const pdfUrl of [
      's3://pmc-oa-opendata/PMC999999.1/PMC999999.1.pdf',
      's3://other-bucket/PMC123456.1/PMC123456.1.pdf',
      'https://evil.example.org/PMC123456.1/PMC123456.1.pdf',
      's3://pmc-oa-opendata/PMC123456.1/../x.pdf',
    ]) {
      const h = harness({
        'www.ebi.ac.uk': europePmc,
        [BUCKET]: (url) => url.pathname === '/' ? listing('PMC123456.1/') : json({ pdf_url: pdfUrl }),
      });
      expect((await h.adapter.resolveCandidates(record)).map((c) => c.url)).toEqual([WEBSITE]);
    }
  });
});

describe('PMC download and validation', () => {
  const candidate = (url: string) => ({
    provider: 'pmc' as const, url, accessMode: 'open_access_http' as const,
    documentVersion: 'unknown' as const, fileRole: 'main_article' as const,
  });

  it('fails the "preparing to download" HTML page as DOWNLOAD_NOT_PDF with Content-Type and final URL', async () => {
    const h = harness({ 'pmc.ncbi.nlm.nih.gov': () => new Response(INTERSTITIAL, { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } }) });
    await expect(h.adapter.download(candidate(WEBSITE))).rejects.toMatchObject({
      code: 'DOWNLOAD_NOT_PDF',
      message: expect.stringMatching(/text\/html.*final URL:.*pmc\.ncbi\.nlm\.nih\.gov\/articles\/PMC123456\/pdf\//is),
    });
    await expect(h.adapter.download(candidate(WEBSITE))).rejects.toMatchObject({
      message: expect.stringMatching(/interstitial|bot-protection|not a corrupt file/i),
    });
  });

  it('also catches an HTML page served with a PDF content type and still names the URL', async () => {
    const h = harness({ 'pmc.ncbi.nlm.nih.gov': () => new Response(INTERSTITIAL, { status: 200, headers: { 'content-type': 'application/pdf' } }) });
    const error = await h.adapter.download(candidate(WEBSITE)).then(
      () => { throw new Error('expected DOWNLOAD_NOT_PDF'); },
      (value) => value,
    );
    expect(error).toMatchObject({ code: 'DOWNLOAD_NOT_PDF' });
    expect(error.message).toContain('application/pdf');
    expect(error.message).toContain(WEBSITE);
    expect(error.message).toMatch(/not a corrupt file/i);
  });

  it('downloads a bucket PDF and the verifier accepts the downloaded bytes as-is', async () => {
    const h = harness({ [BUCKET]: () => new Response(MINIMAL_PDF, { status: 200, headers: { 'content-type': 'binary/octet-stream' } }) });
    const download = await h.adapter.download(candidate(`https://${BUCKET}/PMC123456.1/PMC123456.1.pdf`));
    const result = await verifyPdf(download.bytes, { doi: '10.1000/example', title: 'Hello PDF' });
    expect(result).toMatchObject({ pageCount: 1, titleMatch: true });
  });
});
