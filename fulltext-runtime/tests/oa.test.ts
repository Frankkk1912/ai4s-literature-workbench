import { describe, expect, it } from 'vitest';
import { FulltextError } from '../src/errors.js';
import { OaAdapter, type OaAdapterOptions } from '../src/providers/oa.js';
import type { FetchRecord } from '../src/domain.js';

/**
 * All HTTP in these tests is a fake fetch: no live Unpaywall/PMC/arXiv
 * network, and the fake DNS resolver keeps address checks offline too.
 */
function json(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });
}

function pdf(status = 200): Response {
  return new Response('%PDF-1.4 fixture', { status, headers: { 'content-type': 'application/pdf' } });
}

interface Harness {
  adapter: OaAdapter;
  requests: Array<{ url: string; init?: RequestInit }>;
  respond: (routes: Record<string, (url: URL) => Response>) => void;
}

function harness(routes: Record<string, (url: URL) => Response> = {}, overrides: Partial<OaAdapterOptions> = {}): Harness {
  const requests: Array<{ url: string; init?: RequestInit }> = [];
  const current = { routes };
  const adapter = new OaAdapter({
    timeoutMs: 5000,
    maxBytes: 1024 * 1024,
    unpaywallEmail: 'workbench@example.org',
    // Caps high enough that resolve/download tests exercise the sources, not the limiter.
    rateLimit: { minIntervalMs: 0, hourlyCapPerHost: 500, dailyCapPerHost: 5_000, hourlyCapTotal: 5_000, dailyCapTotal: 50_000 },
    lookupImpl: async () => [{ address: '93.184.216.34' }],
    fetchImpl: async (input: URL, init?: RequestInit) => {
      requests.push({ url: input.toString(), init });
      const handler = current.routes[input.hostname];
      if (!handler) return new Response('not found', { status: 404 });
      return handler(input);
    },
    now: () => 1_000_000,
    sleep: async () => {},
    ...overrides,
  });
  return {
    adapter,
    requests,
    respond: (next: Record<string, (url: URL) => Response>) => { current.routes = next; },
  };
}

function record(fields: Partial<FetchRecord> = {}): FetchRecord {
  return {
    evidenceId: 'doi:10.1000/example',
    zoteroItemKey: 'ABCD1234',
    doi: '10.1000/example',
    title: 'Example article',
    itemType: 'journalArticle',
    candidateUrls: [],
    ...fields,
  };
}

const UNPAYWALL_FIXTURE = {
  doi: '10.1000/example',
  is_oa: true,
  oa_locations: [
    { url_for_pdf: 'https://publisher.example.org/example.pdf', url_for_landing_page: 'https://publisher.example.org/example', host_type: 'publisher', version: 'publishedVersion' },
    { url_for_pdf: 'https://repository.example.org/bitstream/example.pdf', url_for_landing_page: 'https://repository.example.org/example', host_type: 'repository', version: 'acceptedVersion' },
    { url: 'https://publisher.example.org/example', url_for_landing_page: 'https://publisher.example.org/example', host_type: 'publisher', version: 'publishedVersion' },
  ],
};

describe('OaAdapter.resolveCandidates', () => {
  it('resolves PMC from a Europe PMC DOI lookup', async () => {
    const h = harness({ 'www.ebi.ac.uk': () => json({ resultList: { result: [{ pmcid: 'PMC123456' }] } }) });
    const candidates = await h.adapter.resolveCandidates(record());
    expect(candidates).toEqual([{
      provider: 'pmc', url: 'https://pmc.ncbi.nlm.nih.gov/articles/PMC123456/pdf/',
      accessMode: 'open_access_http', documentVersion: 'unknown', fileRole: 'main_article',
    }]);
    expect(h.requests.map((entry) => entry.url)[0]).toContain('/europepmc/webservices/rest');
  });

  it('resolves Unpaywall oa_locations into publisher and repository candidates', async () => {
    const h = harness({
      'www.ebi.ac.uk': () => json({ resultList: { result: [] } }),
      'api.unpaywall.org': () => json(UNPAYWALL_FIXTURE),
    });
    const candidates = await h.adapter.resolveCandidates(record());
    const unpaywall = candidates.filter((candidate) => candidate.provider === 'unpaywall');
    expect(unpaywall).toEqual([
      { provider: 'unpaywall', url: 'https://publisher.example.org/example.pdf', accessMode: 'publisher_open_access', documentVersion: 'version_of_record', fileRole: 'main_article' },
      { provider: 'unpaywall', url: 'https://repository.example.org/bitstream/example.pdf', accessMode: 'open_access_http', documentVersion: 'accepted_manuscript', fileRole: 'main_article' },
    ]);
    // A landing page without a direct PDF URL is never turned into a candidate.
    expect(candidates.some((candidate) => candidate.url.endsWith('/example'))).toBe(false);
  });

  it('skips Unpaywall entirely when no contact email is configured', async () => {
    const h = harness({ 'www.ebi.ac.uk': () => json({ resultList: { result: [] } }) }, { unpaywallEmail: undefined });
    const candidates = await h.adapter.resolveCandidates(record());
    expect(candidates.some((candidate) => candidate.provider === 'unpaywall')).toBe(false);
    expect(h.requests.some((entry) => entry.url.includes('api.unpaywall.org'))).toBe(false);
    expect(h.adapter.providerNames()).not.toContain('unpaywall');
  });

  it('resolves arXiv from arxiv_id, a 10.48550 DOI, and an arxiv: repository_id', async () => {
    const noSources = harness({});
    const byId = await noSources.adapter.resolveCandidates(record({ doi: undefined, arxivId: '2401.12345' }));
    expect(byId).toEqual([{ provider: 'arxiv', url: 'https://arxiv.org/pdf/2401.12345', accessMode: 'open_access_http', documentVersion: 'preprint', fileRole: 'main_article' }]);

    const byDoi = await noSources.adapter.resolveCandidates(record({ doi: '10.48550/arXiv.2401.12345v2' }));
    expect(byDoi).toHaveLength(1);
    expect(byDoi[0]?.url).toBe('https://arxiv.org/pdf/2401.12345v2');

    const byRepository = await noSources.adapter.resolveCandidates(record({ doi: undefined, repositoryId: 'arXiv:hep-th/9901001' }));
    expect(byRepository).toEqual([{ provider: 'arxiv', url: 'https://arxiv.org/pdf/hep-th/9901001', accessMode: 'open_access_http', documentVersion: 'preprint', fileRole: 'main_article' }]);
  });

  it('builds a bioRxiv/medRxiv PDF URL directly from a server-prefixed repository_id', async () => {
    const h = harness({});
    const candidates = await h.adapter.resolveCandidates(record({ repositoryId: 'medrxiv:10.1101/2020.09.09.20191205' }));
    expect(candidates).toEqual([{
      provider: 'biorxiv-medrxiv', url: 'https://www.medrxiv.org/content/10.1101/2020.09.09.20191205v1.full.pdf',
      accessMode: 'open_access_http', documentVersion: 'preprint', fileRole: 'main_article',
    }]);
    // The explicit server prefix means no api.biorxiv.org lookup is needed.
    expect(h.requests.some((entry) => entry.url.includes('api.biorxiv.org'))).toBe(false);
  });

  it('asks the public bioRxiv details API which server hosts a bare 10.1101 DOI', async () => {
    const h = harness({
      'api.biorxiv.org': (url) => json(url.toString().includes('/details/biorxiv/')
        ? { messages: [{ status: 'no posts found' }], collection: [] }
        : { messages: [{ status: 'ok' }], collection: [{ doi: '10.1101/2020.09.09.20191205', version: '2' }] }),
    });
    const candidates = await h.adapter.resolveCandidates(record({ doi: '10.1101/2020.09.09.20191205' }));
    expect(candidates).toEqual([{
      provider: 'biorxiv-medrxiv', url: 'https://www.medrxiv.org/content/10.1101/2020.09.09.20191205v2.full.pdf',
      accessMode: 'open_access_http', documentVersion: 'preprint', fileRole: 'main_article',
    }]);
    expect(h.requests.map((entry) => entry.url).filter((url) => url.includes('api.biorxiv.org'))).toEqual([
      'https://api.biorxiv.org/details/biorxiv/10.1101/2020.09.09.20191205',
      'https://api.biorxiv.org/details/medrxiv/10.1101/2020.09.09.20191205',
    ]);
  });

  it('recognizes the newer bioRxiv 10.64898 DOI prefix and repository_id form', async () => {
    const byRepository = await harness({}).adapter.resolveCandidates(record({
      doi: undefined, repositoryId: 'biorxiv:10.64898/2026.02.04.703804',
    }));
    expect(byRepository).toEqual([{
      provider: 'biorxiv-medrxiv',
      url: 'https://www.biorxiv.org/content/10.64898/2026.02.04.703804v1.full.pdf',
      accessMode: 'open_access_http', documentVersion: 'preprint', fileRole: 'main_article',
    }]);

    const h = harness({
      'api.biorxiv.org': () => json({
        messages: [{ status: 'ok' }],
        collection: [{ doi: '10.64898/2026.02.04.703804', version: '1' }],
      }),
    });
    const byDoi = await h.adapter.resolveCandidates(record({ doi: '10.64898/2026.02.04.703804' }));
    expect(byDoi).toEqual([{
      provider: 'biorxiv-medrxiv',
      url: 'https://www.biorxiv.org/content/10.64898/2026.02.04.703804v1.full.pdf',
      accessMode: 'open_access_http', documentVersion: 'preprint', fileRole: 'main_article',
    }]);
    expect(h.requests.map((entry) => entry.url).filter((url) => url.includes('api.biorxiv.org'))).toEqual([
      'https://api.biorxiv.org/details/biorxiv/10.64898/2026.02.04.703804',
    ]);
  });

  it('keeps caller-supplied candidate URLs after the discovered sources and deduplicates', async () => {
    const h = harness({});
    const candidates = await h.adapter.resolveCandidates(record({
      doi: '10.48550/arXiv.2401.12345',
      candidateUrls: ['https://mirror.example.org/2401.12345.pdf', 'https://arxiv.org/pdf/2401.12345'],
    }));
    expect(candidates.map((candidate) => candidate.provider)).toEqual(['arxiv', 'candidate-oa-url']);
    expect(candidates[1]?.url).toBe('https://mirror.example.org/2401.12345.pdf');
  });
});

describe('OaAdapter.download', () => {
  const candidate = (url: string) => ({
    provider: 'candidate-oa-url' as const, url, accessMode: 'open_access_http' as const,
    documentVersion: 'unknown' as const, fileRole: 'main_article' as const,
  });

  it('downloads a safe PDF candidate', async () => {
    const h = harness({ 'oa.example.org': () => pdf() });
    const download = await h.adapter.download(candidate('https://oa.example.org/article.pdf'));
    expect(new TextDecoder().decode(download.bytes)).toContain('%PDF-1.4');
    expect(download.contentType).toBe('application/pdf');
  });

  it('rejects localhost, credential-bearing, and private-network targets', async () => {
    const h = harness({});
    await expect(h.adapter.download(candidate('http://localhost/article.pdf'))).rejects.toMatchObject({ code: 'UNSAFE_DOWNLOAD_URL' });
    await expect(h.adapter.download(candidate('https://user:pass@oa.example.org/article.pdf'))).rejects.toMatchObject({ code: 'UNSAFE_DOWNLOAD_URL' });
    await expect(h.adapter.download(candidate('http://192.168.1.5/article.pdf'))).rejects.toMatchObject({ code: 'UNSAFE_DOWNLOAD_URL' });
    expect(h.requests).toHaveLength(0);
  });

  it('rejects a redirect that lands on a private-network address', async () => {
    const h = harness({ 'oa.example.org': () => new Response(null, { status: 302, headers: { location: 'http://10.0.0.5/article.pdf' } }) });
    await expect(h.adapter.download(candidate('https://oa.example.org/article.pdf'))).rejects.toMatchObject({ code: 'UNSAFE_DOWNLOAD_URL' });
    expect(h.requests).toHaveLength(1);
  });

  it('treats HTTP 429 as a per-host pause, not a job-wide stop', async () => {
    const h = harness({ 'blocked.example.org': () => new Response('slow down', { status: 429 }) });
    await expect(h.adapter.download(candidate('https://blocked.example.org/a.pdf'))).rejects.toMatchObject({ code: 'RATE_LIMITED' });
    const afterFirstBlock = h.requests.length;
    // The same host is now skipped without another request...
    await expect(h.adapter.download(candidate('https://blocked.example.org/b.pdf'))).rejects.toMatchObject({ code: 'RATE_LIMITED' });
    expect(h.requests.length).toBe(afterFirstBlock);
    // ...but a different host still downloads fine.
    h.respond({ 'healthy.example.org': () => pdf() });
    await expect(h.adapter.download(candidate('https://healthy.example.org/c.pdf'))).resolves.toBeDefined();
    const warnings = h.adapter.drainRateLimitWarnings();
    expect(warnings.join(' ')).toContain('blocked.example.org');
  });

  it('treats HTTP 403 the same as 429 and surfaces a clear warning', async () => {
    const h = harness({ 'denied.example.org': () => new Response('forbidden', { status: 403 }) });
    await expect(h.adapter.download(candidate('https://denied.example.org/a.pdf'))).rejects.toMatchObject({ code: 'RATE_LIMITED' });
    const warnings = h.adapter.drainRateLimitWarnings();
    expect(warnings.join(' ')).toContain('denied.example.org');
    expect(warnings.join(' ')).toContain('HTTP 403');
  });

  it('charges each redirect hop and only cools down the publisher that returned 429', async () => {
    const h = harness({
      'example.edu': (url) => url.pathname === '/redirect'
        ? new Response(null, { status: 302, headers: { location: 'https://publisher.example/article.pdf' } })
        : pdf(),
      'publisher.example': () => new Response('slow down', { status: 429 }),
      'other.example': () => pdf(),
    }, { rateLimit: { minIntervalMs: 0, hourlyCapTotal: 4 } });
    const institutional = (url: string) => ({
      ...candidate(url), provider: 'institutional-openurl' as const, accessMode: 'direct_entitled_network' as const,
    });
    await expect(h.adapter.download(institutional('https://example.edu/redirect'))).rejects.toMatchObject({ code: 'RATE_LIMITED' });
    await expect(h.adapter.download(institutional('https://publisher.example/second.pdf'))).rejects.toMatchObject({ code: 'RATE_LIMITED' });
    await expect(h.adapter.download(institutional('https://example.edu/another.pdf'))).resolves.toBeDefined();
    await expect(h.adapter.download(candidate('https://other.example/first.pdf'))).resolves.toBeDefined();
    await expect(h.adapter.download(candidate('https://other.example/second.pdf'))).rejects.toMatchObject({ code: 'RATE_LIMITED' });
    expect(h.requests.map(({ url }) => new URL(url).hostname)).toEqual(['example.edu', 'publisher.example', 'example.edu', 'other.example']);
    expect(h.adapter.drainRateLimitWarnings().join(' ')).toMatch(/publisher\.example returned HTTP 429/);
  });

  it('rechecks the final PDF URL for supplementary material', async () => {
    const h = harness({
      'resolver.example': () => new Response(null, { status: 302, headers: { location: 'https://publisher.example/%73upplement.pdf' } }),
      'publisher.example': () => pdf(),
    });
    await expect(h.adapter.download(candidate('https://resolver.example/article.pdf'))).rejects.toMatchObject({ code: 'MAIN_ARTICLE_NOT_VERIFIED' });
  });

  it('spaces requests to the same host by the configured interval', async () => {
    let clock = 1_000_000;
    const sleeps: number[] = [];
    const h = harness({ 'oa.example.org': () => pdf() }, {
      rateLimit: { minIntervalMs: 1500, hourlyCapPerHost: 500, dailyCapPerHost: 5_000, hourlyCapTotal: 5_000, dailyCapTotal: 50_000 },
      now: () => clock,
      sleep: async (ms: number) => { sleeps.push(ms); clock += ms; },
    });
    await h.adapter.download(candidate('https://oa.example.org/a.pdf'));
    await h.adapter.download(candidate('https://oa.example.org/b.pdf'));
    expect(sleeps).toEqual([1500]);
    expect(h.requests.map((entry) => entry.url).sort()).toEqual(['https://oa.example.org/a.pdf', 'https://oa.example.org/b.pdf'].sort());
  });

  it('reports the provider list and rate-limit policy for capabilities', () => {
    const adapter = new OaAdapter({ timeoutMs: 5000, maxBytes: 1024 * 1024, unpaywallEmail: 'workbench@example.org' });
    expect(adapter.providerNames()).toEqual(['pmc', 'unpaywall', 'arxiv', 'biorxiv-medrxiv', 'candidate-oa-url']);
    expect(adapter.rateLimitPolicy()).toMatchObject({
      per_host: { min_interval_ms: 1500, hourly_cap: 60, daily_cap: 300 },
      total: { hourly_cap: 120, daily_cap: 600 },
      on_http_403_or_429: expect.stringContaining('continue with other hosts'),
    });
    expect(harness({}).adapter.providerNames()).toEqual(['pmc', 'unpaywall', 'arxiv', 'biorxiv-medrxiv', 'candidate-oa-url']);
  });

  it('propagates other download errors untouched', async () => {
    const h = harness({ 'gone.example.org': () => new Response('not found', { status: 404 }) });
    await expect(h.adapter.download(candidate('https://gone.example.org/a.pdf'))).rejects.toMatchObject({ code: 'NO_OPEN_ACCESS_COPY' });
    expect(() => { throw new FulltextError('RATE_LIMITED', 'x'); }).toBeDefined();
  });
});
