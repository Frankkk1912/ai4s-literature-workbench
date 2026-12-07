import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FulltextBroker } from '../src/broker.js';
import { FulltextError } from '../src/errors.js';
import { sha256 } from '../src/lib/canonical.js';
import { InstitutionalOpenUrl } from '../src/providers/institutional-openurl.js';
import { OaAdapter } from '../src/providers/oa.js';
import { FulltextStore } from '../src/store.js';
import type { Candidate, FetchRecord, FulltextAdapter, PdfVerification } from '../src/domain.js';
// D8 layout: from fulltext-runtime/tests, the Zotero runtime is ../../runtime.
import { validateFulltextHandoff } from '../../runtime/src/features/fulltext/handoff-contract.js';

const directories: string[] = [];

async function temporaryDirectory(): Promise<string> {
  const path = await mkdtemp(join(tmpdir(), 'literature-fulltext-test-'));
  directories.push(path);
  return path;
}

afterEach(async () => { await Promise.all(directories.splice(0).map((path) => rm(path, { recursive: true, force: true }))); });

class FakeAdapter implements FulltextAdapter {
  constructor(protected readonly available: Set<string>) {}
  providerNames(): string[] { return ['fixture-oa']; }
  async resolveCandidates(record: FetchRecord): Promise<Candidate[]> {
    return this.available.has(record.evidenceId)
      ? [{ provider: 'candidate-oa-url', url: 'https://oa.example.org/article.pdf', accessMode: 'open_access_http', documentVersion: 'version_of_record', fileRole: 'main_article' }]
      : [];
  }
  async download(): Promise<{ bytes: Uint8Array; contentType: string }> {
    return { bytes: new TextEncoder().encode('%PDF-1.4\nfixture bytes for a verified PDF\n'), contentType: 'application/pdf' };
  }
}

/** First candidate's host is throttled; the second host still serves the PDF. */
class RateLimitedThenOkAdapter extends FakeAdapter {
  private downloads = 0;
  private readonly warnings: string[] = ['Host throttled.example.org returned HTTP 429; this host is being paused to protect the local network address.'];
  async resolveCandidates(record: FetchRecord): Promise<Candidate[]> {
    return this.available.has(record.evidenceId)
      ? [
        { provider: 'pmc', url: 'https://throttled.example.org/a.pdf', accessMode: 'open_access_http', documentVersion: 'version_of_record', fileRole: 'main_article' },
        { provider: 'candidate-oa-url', url: 'https://oa.example.org/article.pdf', accessMode: 'open_access_http', documentVersion: 'version_of_record', fileRole: 'main_article' },
      ]
      : [];
  }
  async download(candidate: Candidate): Promise<{ bytes: Uint8Array; contentType: string }> {
    this.downloads += 1;
    if (candidate.provider === 'pmc') throw new FulltextError('RATE_LIMITED', 'Host throttled.example.org returned HTTP 429; this host is being paused to protect the local network address.');
    return { bytes: new TextEncoder().encode('%PDF-1.4\nfixture bytes for a verified PDF\n'), contentType: 'application/pdf' };
  }
  drainRateLimitWarnings(): string[] { return this.warnings.splice(0, this.warnings.length); }
  downloadCount(): number { return this.downloads; }
}

// 400 x 25ms = 10s of polling (vitest testTimeout is 15s in vitest.config.ts,
// so this inner budget reports the last job status before vitest kills the test).
// The original 100 x 5ms budget expired on Windows CI before the queued job
// reached its terminal state. Assertions are unchanged.
async function waitFor(broker: FulltextBroker, jobId: string, state: string): Promise<Record<string, any>> {
  for (let attempt = 0; attempt < 400; attempt += 1) {
    const status = await broker.status(jobId);
    if (status.state === state) return status as Record<string, any>;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`Timed out waiting for ${jobId} to reach ${state}.`);
}

function request(records: Array<Partial<FetchRecord>> = []): any {
  return {
    requestId: 'a'.repeat(64), routePolicy: 'oa_only', records: records.length ? records.map((record, index) => ({
      evidenceId: record.evidenceId ?? `doi:10.1000/example-${index}`,
      zoteroItemKey: record.zoteroItemKey ?? `ABCD123${index}`,
      doi: record.doi ?? `10.1000/example-${index}`,
      arxivId: record.arxivId,
      pmid: record.pmid,
      title: record.title ?? `Example article ${index}`,
      itemType: record.itemType ?? 'journalArticle', candidateUrls: record.candidateUrls ?? [],
    })) : [{ evidenceId: 'doi:10.1000/example', zoteroItemKey: 'ABCD1234', doi: '10.1000/example', title: 'Example article', itemType: 'journalArticle', candidateUrls: [] }],
  };
}

describe('FulltextBroker OA-only jobs', () => {
  it('writes a compact hashed handoff only for strongly verified OA PDFs', async () => {
    const root = await temporaryDirectory();
    const bytes = new TextEncoder().encode('%PDF-1.4\nfixture bytes for a verified PDF\n');
    const broker = new FulltextBroker(
      new FulltextStore(join(root, 'data'), join(root, 'exchange')),
      new FakeAdapter(new Set(['doi:10.1000/example-0'])),
      async () => ({ sha256: sha256(bytes), md5: 'b'.repeat(32), bytes: bytes.byteLength, pageCount: 1, level: 'strong_identifier', doiMatch: true, titleMatch: true }),
    );
    const submitted = await broker.submit(request([{}, { evidenceId: 'doi:10.1000/missing', zoteroItemKey: 'EFGH5678' }]));
    const retry = await broker.submit(request([{}, { evidenceId: 'doi:10.1000/missing', zoteroItemKey: 'EFGH5678' }]));
    expect(retry).toEqual({ jobId: submitted.jobId, reused: true });
    const status = await waitFor(broker, submitted.jobId, 'partial');
    expect(status.counts).toMatchObject({ requested: 2, verified: 1, unavailable: 1 });
    expect(status.handoff_id).toMatch(/^fth-/);
    const handoff = JSON.parse(await readFile(join(root, 'exchange', 'handoffs', `${status.handoff_id}.json`), 'utf8'));
    expect(validateFulltextHandoff(handoff)).toMatchObject({ handoff_id: status.handoff_id, handoff_hash: status.handoff_hash });
    expect(handoff.records).toHaveLength(1);
    expect(handoff.records[0]).toMatchObject({ evidence_id: 'doi:10.1000/example-0', retrieval: { file_role: 'main_article' }, verification: { level: 'strong_identifier' } });
    expect(handoff).not.toHaveProperty('artifact_path');
    expect(await readFile(join(root, 'exchange', 'artifacts', `${sha256(bytes)}.pdf`))).toEqual(Buffer.from(bytes));
  });

  it('rejects request-id reuse for a different canonical request', async () => {
    const root = await temporaryDirectory();
    const broker = new FulltextBroker(new FulltextStore(join(root, 'data'), join(root, 'exchange')), new FakeAdapter(new Set()), async () => ({ sha256: 'a'.repeat(64), md5: 'b'.repeat(32), bytes: 500, pageCount: 1, level: 'strong_identifier', doiMatch: true, titleMatch: true }));
    const submitted = await broker.submit(request());
    await expect(broker.submit({ ...request(), records: [{ ...request().records[0]!, title: 'Different article' }] }))
      .rejects.toEqual(expect.objectContaining({ code: 'REQUEST_ID_CONFLICT' }));
    await waitFor(broker, submitted.jobId, 'failed');
  });

  it('writes both failed candidates into the receipt attempts array', async () => {
    const root = await temporaryDirectory();
    const store = new FulltextStore(join(root, 'data'), join(root, 'exchange'));
    const adapter: FulltextAdapter = {
      providerNames: () => ['pmc', 'candidate-oa-url'],
      async resolveCandidates() {
        return [
          { provider: 'pmc', url: 'https://pmc.example.org/a.pdf', accessMode: 'open_access_http', documentVersion: 'version_of_record', fileRole: 'main_article' },
          { provider: 'candidate-oa-url', url: 'https://oa.example.org/b.pdf', accessMode: 'open_access_http', documentVersion: 'version_of_record', fileRole: 'main_article' },
        ];
      },
      async download(candidate) {
        if (candidate.provider === 'pmc') {
          throw new FulltextError('RATE_LIMITED', 'Host paused', { httpStatus: 403 });
        }
        throw new FulltextError('DOWNLOAD_NOT_PDF', 'HTML interstitial', { httpStatus: 200 });
      },
    };
    const broker = new FulltextBroker(store, adapter, async () => {
      throw new Error('verifier should not run');
    });
    const submitted = await broker.submit(request([{}]));
    const status = await waitFor(broker, submitted.jobId, 'failed');
    expect(status.records[0]).toMatchObject({ error_code: 'DOWNLOAD_NOT_PDF' });
    // Compact status stays free of attempt URLs; the receipt file carries them.
    expect(JSON.stringify(status)).not.toContain('pmc.example.org');
    const receipt = JSON.parse(await readFile(store.jobReceiptPath(submitted.jobId), 'utf8'));
    expect(receipt.records[0].attempts).toEqual([
      { provider: 'pmc', url: 'https://pmc.example.org/a.pdf', http_status: 403, outcome: 'RATE_LIMITED' },
      { provider: 'candidate-oa-url', url: 'https://oa.example.org/b.pdf', http_status: 200, outcome: 'DOWNLOAD_NOT_PDF' },
    ]);
  });

  it('accepts weak_title when the caller supplied explicit candidate_urls', async () => {
    const root = await temporaryDirectory();
    const bytes = new TextEncoder().encode('%PDF-1.4\nfixture title-only PDF bytes\n');
    const broker = new FulltextBroker(
      new FulltextStore(join(root, 'data'), join(root, 'exchange')),
      new FakeAdapter(new Set(['doi:10.1000/manual-url'])),
      async () => ({
        sha256: sha256(bytes), md5: 'b'.repeat(32), bytes: bytes.byteLength, pageCount: 1,
        level: 'weak_title', doiMatch: false, titleMatch: true, arxivMatch: false,
      }),
    );
    const submitted = await broker.submit(request([{
      evidenceId: 'doi:10.1000/manual-url',
      zoteroItemKey: 'MANUAL01',
      doi: '10.1000/manual-url',
      title: 'Manual URL article',
      candidateUrls: ['https://oa.example.org/article.pdf'],
    }]));
    const status = await waitFor(broker, submitted.jobId, 'complete');
    expect(status.counts).toMatchObject({ requested: 1, verified: 1 });
    const handoff = JSON.parse(await readFile(join(root, 'exchange', 'handoffs', `${status.handoff_id}.json`), 'utf8'));
    expect(validateFulltextHandoff(handoff).records[0]?.verification).toMatchObject({
      level: 'weak_title', doi_match: false, title_match: true,
    });
  });

  it('still rejects weak_title as IDENTITY_MISMATCH without candidate_urls', async () => {
    const root = await temporaryDirectory();
    const bytes = new TextEncoder().encode('%PDF-1.4\nfixture title-only PDF bytes\n');
    const broker = new FulltextBroker(
      new FulltextStore(join(root, 'data'), join(root, 'exchange')),
      new FakeAdapter(new Set(['doi:10.1000/example-0'])),
      async () => ({
        sha256: sha256(bytes), md5: 'b'.repeat(32), bytes: bytes.byteLength, pageCount: 1,
        level: 'weak_title', doiMatch: false, titleMatch: true, arxivMatch: false,
      }),
    );
    const submitted = await broker.submit(request([{}]));
    const status = await waitFor(broker, submitted.jobId, 'failed');
    expect(status.records[0]).toMatchObject({ error_code: 'IDENTITY_MISMATCH', state: 'unverified' });
  });

  it('accepts an arXiv PDF whose text has arXiv:id but not the DataCite DOI', async () => {
    const root = await temporaryDirectory();
    const bytes = new TextEncoder().encode('%PDF-1.4\nfixture arxiv verified bytes\n');
    const adapter: FulltextAdapter = {
      providerNames: () => ['arxiv'],
      async resolveCandidates(record) {
        return record.arxivId
          ? [{ provider: 'arxiv', url: `https://arxiv.org/pdf/${record.arxivId}`, accessMode: 'open_access_http', documentVersion: 'preprint', fileRole: 'main_article' }]
          : [];
      },
      async download() {
        return { bytes, contentType: 'application/pdf' };
      },
    };
    const broker = new FulltextBroker(
      new FulltextStore(join(root, 'data'), join(root, 'exchange')),
      adapter,
      async (_bytes, target) => ({
        sha256: sha256(bytes), md5: 'b'.repeat(32), bytes: bytes.byteLength, pageCount: 1,
        level: target.arxivId === '2611.20368' ? 'strong_identifier' : 'mismatch',
        doiMatch: false, titleMatch: true, arxivMatch: target.arxivId === '2611.20368',
      }),
    );
    const submitted = await broker.submit(request([{
      evidenceId: 'arxiv:2611.20368',
      zoteroItemKey: 'ARXIV001',
      doi: '10.48550/arXiv.2611.20368',
      arxivId: '2611.20368',
      title: 'HoloGene Methods',
    }]));
    const status = await waitFor(broker, submitted.jobId, 'complete');
    expect(status.counts).toMatchObject({ requested: 1, verified: 1 });
    expect(status.handoff_id).toMatch(/^fth-/);
  });

  it('keeps trying other hosts after one host is rate limited and surfaces the warning', async () => {
    const root = await temporaryDirectory();
    const bytes = new TextEncoder().encode('%PDF-1.4\nfixture bytes for a verified PDF\n');
    const adapter = new RateLimitedThenOkAdapter(new Set(['doi:10.1000/example-0']));
    const broker = new FulltextBroker(
      new FulltextStore(join(root, 'data'), join(root, 'exchange')),
      adapter,
      async () => ({ sha256: sha256(bytes), md5: 'b'.repeat(32), bytes: bytes.byteLength, pageCount: 1, level: 'strong_identifier', doiMatch: true, titleMatch: true }),
    );
    const submitted = await broker.submit(request([{}]));
    const status = await waitFor(broker, submitted.jobId, 'complete');
    expect(status.counts).toMatchObject({ requested: 1, verified: 1 });
    expect(adapter.downloadCount()).toBe(2);
    expect(status.message).toMatch(/Verified 1 OA main-article PDF/);
    expect(status.message).toContain('Wait for the cooldown or budget to reset');
    expect(status.message).not.toContain('throttled.example.org');
  });

  it('removes URLs from older persisted jobs while keeping the original request ID and handoff', async () => {
    const root = await temporaryDirectory();
    const store = new FulltextStore(join(root, 'data'), join(root, 'exchange'));
    const adapter = new FakeAdapter(new Set(['doi:10.1000/example']));
    const verifier = async (bytes: Uint8Array): Promise<PdfVerification> => ({
      sha256: sha256(bytes), md5: 'b'.repeat(32), bytes: bytes.byteLength, pageCount: 1,
      level: 'strong_identifier', doiMatch: true, titleMatch: true,
    });
    const input = request();
    const broker = new FulltextBroker(store, adapter, verifier);
    const { jobId } = await broker.submit(input);
    const complete = await waitFor(broker, jobId, 'complete');
    const legacy = JSON.parse(await readFile(store.jobPath(jobId), 'utf8'));
    const oldUrl = 'https://repository.example/article.pdf?signature=old';
    legacy.request.records = [{ ...input.records[0], candidateUrls: [oldUrl] }];
    legacy.message = `Old status for ${oldUrl}`;
    const verified = legacy.records[0].verified;
    verified.candidate = { ...verified.source, url: oldUrl };
    delete verified.source;
    await writeFile(store.jobPath(jobId), JSON.stringify(legacy));

    const restarted = new FulltextBroker(store, adapter, verifier);
    expect(await restarted.submit(input)).toEqual({ jobId, reused: true });
    expect(await restarted.status(jobId)).toMatchObject({ state: 'complete', handoff_hash: complete.handoff_hash });
    expect(await readFile(store.jobPath(jobId), 'utf8')).not.toContain(oldUrl);
    expect((await store.loadJob(jobId))?.records[0]?.verified?.source.provider).toBe('candidate-oa-url');
  });
});

const RESOLVER = 'https://example.edu/resolve?private=fixture-marker&{openurl_query}';
const EXPANDED = 'https://example.edu/resolve?private=fixture-marker';
const OA_CANDIDATE = 'https://repository.example/article.pdf?temporary=oa-signature';

async function institutionalHarness(
  response: (url: URL) => Response,
  { configured = true, verify = true } = {},
) {
  const root = await temporaryDirectory();
  const store = new FulltextStore(join(root, 'data'), join(root, 'exchange'));
  const saveJob = vi.spyOn(store, 'saveJob');
  const fetchImpl = vi.fn(async (url: URL) => url.hostname === 'www.ebi.ac.uk'
    ? new Response(JSON.stringify({ resultList: { result: [] } }))
    : response(url));
  const adapter = new OaAdapter({
    fetchImpl, lookupImpl: async () => [{ address: '93.184.216.34' }],
    maxBytes: 1024, timeoutMs: 200, rateLimit: { minIntervalMs: 0 },
  });
  const resolver = configured ? new InstitutionalOpenUrl(RESOLVER) : undefined;
  const verifyFixture = async (bytes: Uint8Array): Promise<PdfVerification> => ({
    sha256: sha256(bytes), md5: 'b'.repeat(32), bytes: bytes.byteLength, pageCount: 1,
    level: 'strong_identifier', doiMatch: true, titleMatch: true,
  });
  const broker = new FulltextBroker(store, adapter, verify ? verifyFixture : undefined, { resolver });
  return { broker, fetchImpl, store, saveJob };
}

function fixturePdf() {
  return new Response('%PDF-1.4 fixture', { headers: { 'content-type': 'application/pdf' } });
}

describe('institutional HTTP routing', () => {
  it('never tries the resolver for oa_only and reports the missing config for institutional policies', async () => {
    const oa = await institutionalHarness(fixturePdf);
    const first = await oa.broker.submit(request());
    const status = await waitFor(oa.broker, first.jobId, 'failed');
    expect(status.records[0]).toMatchObject({ error_code: 'NO_MATCHING_PROVIDER' });
    expect(oa.fetchImpl.mock.calls.map(([url]) => url.hostname)).toEqual(['www.ebi.ac.uk']);

    const missing = await institutionalHarness(fixturePdf, { configured: false });
    const second = await missing.broker.submit({ ...request(), routePolicy: 'oa_then_institutional' });
    const failed = await waitFor(missing.broker, second.jobId, 'failed');
    expect(failed.records[0]).toMatchObject({ error_code: 'INSTITUTION_ACCESS_UNAVAILABLE' });
    expect(failed.user_action_required).toBe(false);
  });

  it.each(['oa_then_institutional', 'oa_then_current_entitlement'])('tries OA first then produces a URL-free handoff with %s', async (routePolicy) => {
    const h = await institutionalHarness((url) => url.hostname === 'example.edu' ? fixturePdf() : new Response('gone', { status: 404 }));
    const { jobId } = await h.broker.submit({ ...request([{ candidateUrls: [OA_CANDIDATE] }]), routePolicy });
    const status = await waitFor(h.broker, jobId, 'complete');
    const rawHandoff = await readFile(h.store.handoffPath(status.handoff_id), 'utf8');
    const handoff = validateFulltextHandoff(JSON.parse(rawHandoff));
    expect(handoff.records[0]?.retrieval).toMatchObject({ provider: 'institutional-openurl', access_mode: 'direct_entitled_network' });
    expect(handoff.records[0]?.expected_parent).toMatchObject({ doi: '10.1000/example-0', title: 'Example article 0' });
    expect(h.fetchImpl.mock.calls.map(([url]) => url.hostname)).toEqual(['www.ebi.ac.uk', 'repository.example', 'example.edu']);
    const persisted = await h.store.loadJob(jobId);
    expect(persisted?.records[0]?.verified?.source).toEqual({
      provider: 'institutional-openurl', accessMode: 'direct_entitled_network', documentVersion: 'unknown', fileRole: 'main_article',
    });
    expect(h.saveJob.mock.calls.map(([job]) => job.state)).toEqual(expect.arrayContaining(['retrieving_institutional_pdf', 'validating_institutional_candidate']));
    expect(persisted?.request).toEqual({ requestId: 'a'.repeat(64), routePolicy });
    // Compact status and handoff stay URL-free; receipt attempts may name the candidate URL.
    expect([JSON.stringify(status), rawHandoff].join('\n')).not.toMatch(/https:\/\/example\.edu|fixture-marker|oa-signature/);
    const receipt = JSON.parse(await readFile(h.store.jobReceiptPath(jobId), 'utf8'));
    expect(receipt.records[0].attempts?.some((attempt: { provider: string }) => attempt.provider === 'institutional-openurl')).toBe(true);
  });

  it('stops before institutional resolution when OA verifies and bars automatic attachments for PMID-only parents', async () => {
    const h = await institutionalHarness(fixturePdf);
    const input = request([{ candidateUrls: [OA_CANDIDATE] }, {}]);
    input.records[1].doi = undefined;
    input.records[1].pmid = '123456';
    const { jobId } = await h.broker.submit({ ...input, routePolicy: 'oa_then_institutional' });
    const status = await waitFor(h.broker, jobId, 'partial');
    expect(status.records[1]).toMatchObject({ error_code: 'ZOTERO_PARENT_DOI_REQUIRED' });
    expect(h.fetchImpl.mock.calls.map(([url]) => url.hostname)).toEqual(['www.ebi.ac.uk', 'repository.example']);
  });

  it('keeps the user action for a challenged record in a partial job', async () => {
    const h = await institutionalHarness((url) => url.search.includes('example-0') ? fixturePdf()
      : new Response('<html><title>Verify you are human</title></html>', { status: 403, headers: { 'content-type': 'text/html' } }));
    const { jobId } = await h.broker.submit({ ...request([{}, {}]), routePolicy: 'oa_then_institutional' });
    const status = await waitFor(h.broker, jobId, 'partial');
    expect(status.handoff_id).toMatch(/^fth-/);
    expect(status.user_action_required).toBe(true);
    expect(status.records[1]).toMatchObject({
      state: 'auth_required', error_code: 'CAPTCHA_OR_CHALLENGE', next_action: expect.stringContaining('new request_id'),
    });
    expect(status.next_action).toContain('does not share cookies');
  });

  it.each([
    ['<html><form><input type="password"></form></html>', 200, 'AUTH_REQUIRED', 'auth_required'],
    ['<html><title>Article abstract</title></html>', 200, 'DOWNLOAD_NOT_PDF', 'failed'],
    ['%PDF-1.4\ncorrupt bytes'.padEnd(300, ' '), 200, 'PDF_INVALID', 'failed'],
    ['forbidden', 403, 'RATE_LIMITED', 'failed'],
    ['slow down', 429, 'RATE_LIMITED', 'failed'],
  ])('classifies route content and HTTP status without treating every failure as auth', async (body, httpStatus, errorCode, state) => {
    const h = await institutionalHarness(() => new Response(body, { status: httpStatus }), { verify: false });
    const { jobId } = await h.broker.submit({ ...request(), routePolicy: 'oa_then_institutional' });
    const status = await waitFor(h.broker, jobId, state);
    expect(status.records[0]).toMatchObject({ error_code: errorCode });
    expect(status.user_action_required).toBe(state === 'auth_required');
    expect(status.handoff_id).toBeNull();
  });

  it.each([Error, FulltextError])('uses fixed failures for raw and typed exceptions', async (ErrorType) => {
    const diagnostic = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      const h = await institutionalHarness((url) => {
        const message = `Fixture transport exception with URL ${url}`;
        throw ErrorType === FulltextError ? new FulltextError('PUBLISHER_ROUTE_CHANGED', message) : new Error(message);
      });
      const { jobId } = await h.broker.submit({ ...request(), routePolicy: 'oa_then_institutional' });
      const status = await waitFor(h.broker, jobId, 'failed');
      expect(status.handoff_id).toBeNull();
      expect(h.fetchImpl.mock.calls.at(-1)?.[0].href).toContain(EXPANDED);
      expect(status.records[0]).toMatchObject({
        error_code: 'PUBLISHER_ROUTE_CHANGED', message: 'The HTTP request could not be completed. Check network access or try another legal source.',
      });
      // Status and stderr stay free of resolver URLs/secrets; receipt attempts keep host+path only.
      expect([JSON.stringify(status), JSON.stringify(diagnostic.mock.calls)].join('\n'))
        .not.toMatch(/https:\/\/example\.edu|fixture-marker|Fixture transport exception/);
      const receipt = JSON.parse(await readFile(h.store.jobReceiptPath(jobId), 'utf8'));
      expect(receipt.records[0].attempts).toEqual([
        expect.objectContaining({
          provider: 'institutional-openurl',
          url: 'https://example.edu/resolve',
          outcome: 'PUBLISHER_ROUTE_CHANGED',
        }),
      ]);
      expect(JSON.stringify(receipt)).not.toContain('fixture-marker');
    } finally {
      diagnostic.mockRestore();
    }
  });
});
