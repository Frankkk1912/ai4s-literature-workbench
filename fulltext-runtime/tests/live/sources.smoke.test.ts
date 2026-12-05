import { describe, expect, it } from 'vitest';
import type { FetchRecord } from '../../src/domain.js';
import { OaAdapter } from '../../src/providers/oa.js';
import { verifyPdf } from '../../src/verification.js';

/**
 * Live smoke test against the real full-text sources. Off by default; runs only
 * with AI4S_LIVE_TESTS=1 (the "Live source smoke" workflow sets it on a weekly
 * schedule, on demand, and on PRs that touch the providers).
 *
 * It exists because the PMC website changed its PDF route in late 2026 and
 * every offline test stayed green while real downloads failed. Each source is a
 * separate test so the run shows exactly which one broke.
 */
const live = process.env.AI4S_LIVE_TESTS === '1';
const d = live ? describe : describe.skip;
const unpaywallEmail = process.env.AI4S_UNPAYWALL_EMAIL?.trim() || undefined;

const adapter = new OaAdapter({ timeoutMs: 60_000, maxBytes: 80 * 1024 * 1024, unpaywallEmail });

function record(doi: string, title: string, extra: Partial<FetchRecord> = {}): FetchRecord {
  return { evidenceId: `doi:${doi}`, zoteroItemKey: 'SMOKE000', doi, title, itemType: 'journalArticle', candidateUrls: [], ...extra };
}

/** An open-access PMC article whose metadata lists a PDF in the PMC cloud bucket. */
const PMC = record('10.1016/j.idm.2020.02.001', 'An updated estimation of the risk of transmission of the novel coronavirus (2019-nCov)');
async function recentBiorxivPreprint(): Promise<FetchRecord> {
  const response = await fetch('https://api.biorxiv.org/details/biorxiv/2024-06-03/2024-06-03/0');
  expect(response.ok).toBe(true);
  const payload: any = await response.json();
  const entry = payload?.collection?.[0];
  expect(entry?.doi).toMatch(/^10\.1101\//);
  return record(entry.doi, entry.title);
}

const ARXIV = record('', 'Attention Is All You Need', { arxivId: '1706.03762' });

d('live full-text sources', { timeout: 120_000 }, () => {
  it('Europe PMC: the search API maps the DOI to its PMCID', async () => {
    const url = `https://www.ebi.ac.uk/europepmc/webservices/rest/search?query=${encodeURIComponent(`DOI:${PMC.doi}`)}&format=json&pageSize=1`;
    const response = await fetch(url, { signal: AbortSignal.timeout(60_000) });
    expect(response.status).toBe(200);
    const payload: any = await response.json();
    expect(payload?.resultList?.result?.[0]?.pmcid).toBe('PMC7029158');
  });

  it('PMC cloud bucket: the newest version PDF downloads and verifies', async () => {
    // Called by PMCID so a slow Europe PMC (checked above) does not hide a bucket problem.
    const candidates = await (adapter as any).pmcCloudCandidates('PMC7029158');
    expect(candidates[0]?.url).toMatch(/^https:\/\/pmc-oa-opendata\.s3\.amazonaws\.com\/PMC7029158\.\d+\/PMC7029158\.\d+\.pdf$/);
    const download = await adapter.download(candidates[0]);
    const result = await verifyPdf(download.bytes, { doi: PMC.doi!, title: PMC.title });
    expect(result).toMatchObject({ level: 'strong_identifier', doiMatch: true, titleMatch: true });
  });

  it('PMC website PDF route: either a PDF or a clean DOWNLOAD_NOT_PDF, never a parser error', async () => {
    const website = { provider: 'pmc' as const, url: 'https://pmc.ncbi.nlm.nih.gov/articles/PMC7029158/pdf/', accessMode: 'open_access_http' as const, documentVersion: 'unknown' as const, fileRole: 'main_article' as const };
    const outcome = await adapter.download(website).then(
      (download) => verifyPdf(download.bytes, { doi: PMC.doi!, title: PMC.title }).then((v) => v.level),
      (error: { code?: string }) => error.code,
    );
    // Informational: records what the website does today without failing on it.
    console.info(`PMC website PDF route outcome: ${outcome}`);
    expect(['strong_identifier', 'DOWNLOAD_NOT_PDF', 'RATE_LIMITED', 'NO_OPEN_ACCESS_COPY']).toContain(outcome);
  });

  it('arXiv: the PDF downloads and its title is found', async () => {
    const candidate = (await adapter.resolveCandidates(ARXIV)).find((c) => c.provider === 'arxiv');
    expect(candidate?.url).toBe('https://arxiv.org/pdf/1706.03762');
    const download = await adapter.download(candidate!);
    const result = await verifyPdf(download.bytes, { doi: '10.48550/arXiv.1706.03762', title: ARXIV.title });
    expect(result.pageCount).toBeGreaterThan(5);
    expect(result.titleMatch).toBe(true);
  });

  it('bioRxiv: the details API resolves a recent preprint to a PDF URL', async () => {
    const preprint = await recentBiorxivPreprint();
    const candidate = (await adapter.resolveCandidates(preprint)).find((c) => c.provider === 'biorxiv-medrxiv');
    expect(candidate?.url).toMatch(/^https:\/\/www\.biorxiv\.org\/content\/10\.1101\/.+v\d+\.full\.pdf$/);
  });

  it('bioRxiv PDF download: a verified PDF or a clean, named refusal', async () => {
    // First live run (Dec 2026, GitHub runner): www.biorxiv.org answered HTTP 403 to the
    // PDF request, while the details API worked. Whether home and campus networks see the
    // same block is not known yet, so this records the outcome instead of failing on it,
    // the same way as the PMC website check above. A parser error or any other code fails.
    const preprint = await recentBiorxivPreprint();
    const candidate = (await adapter.resolveCandidates(preprint)).find((c) => c.provider === 'biorxiv-medrxiv');
    const outcome = await adapter.download(candidate!).then(
      (download) => verifyPdf(download.bytes, { doi: preprint.doi!, title: preprint.title })
        .then((v) => (v.doiMatch || v.titleMatch ? 'verified' : v.level)),
      (error: { code?: string }) => error.code,
    );
    console.info(`bioRxiv PDF download outcome: ${outcome}`);
    expect(['verified', 'RATE_LIMITED', 'CAPTCHA_OR_CHALLENGE', 'DOWNLOAD_NOT_PDF']).toContain(outcome);
  });

  it.skipIf(!unpaywallEmail)('Unpaywall: returns at least one PDF location for an OA article', async () => {
    const candidates = (await adapter.resolveCandidates(PMC)).filter((c) => c.provider === 'unpaywall');
    expect(candidates.length).toBeGreaterThan(0);
  });
});
