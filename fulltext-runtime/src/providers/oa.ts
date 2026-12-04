import type { Candidate, CandidateProvider, DownloadedPdf, DocumentVersion, FetchRecord, FulltextAdapter } from '../domain.js';
import { DEFAULT_RATE_LIMIT_POLICY } from '../lib/rate-limit.js';
import { classifyUrl, SafeHttpClient, type SafeHttpOptions } from '../lib/safe-fetch.js';

function normalizeDoi(value: string): string { return value.replace(/^https?:\/\/(?:dx\.)?doi\.org\//i, '').toLowerCase(); }

const ARXIV_ID = /^(?:[a-z-]+\/\d{7}|\d{4}\.\d{4,5})(?:v\d+)?$/i;

/** arXiv ids arrive as "2401.12345", "2401.12345v2", "arXiv:2401.12345", or old-style "hep-th/9901001". */
function normalizeArxivId(value: string): string | null {
  const id = value.trim().replace(/^arxiv:\s*/i, '');
  return ARXIV_ID.test(id) ? id : null;
}

function arxivIdFromDoi(doi: string): string | null {
  const match = /^10\.48550\/arxiv\.(.+)$/i.exec(normalizeDoi(doi));
  return match ? normalizeArxivId(match[1] ?? '') : null;
}

/** repository_id forms: "arxiv:2401.12345", "biorxiv:10.1101/...", "medrxiv:10.1101/...". */
function arxivIdFromRepository(repositoryId: string): string | null {
  const match = /^arxiv:\s*(.+)$/i.exec(repositoryId.trim());
  return match ? normalizeArxivId(match[1] ?? '') : null;
}

type RxivServer = 'biorxiv' | 'medrxiv';

/** bioRxiv/medRxiv DOIs are always 10.1101/<digits-dots-dashes>; the strict charset keeps the URL interpolation safe. */
const RXIV_DOI = /^10\.1101\/[a-z0-9._-]+$/i;

function rxivServerFromRepository(repositoryId: string): { server: RxivServer; doi: string } | null {
  const match = /^(biorxiv|medrxiv):\s*(.+)$/i.exec(repositoryId.trim());
  if (!match) return null;
  const doi = (match[2] ?? '').trim().toLowerCase();
  return RXIV_DOI.test(doi) ? { server: (match[1] as string).toLowerCase() as RxivServer, doi } : null;
}

function unpaywallVersion(value: unknown): DocumentVersion {
  switch (String(value ?? '')) {
    case 'publishedVersion': return 'version_of_record';
    case 'acceptedVersion': return 'accepted_manuscript';
    case 'submittedVersion': return 'submitted_manuscript';
    default: return 'unknown';
  }
}

export interface OaAdapterOptions extends SafeHttpOptions {
  maxBytes: number;
  /**
   * Unpaywall documents a required contact email on its public API. When no
   * email is configured the Unpaywall source is skipped (and the remaining
   * legal OA sources still run) instead of calling it anonymously.
   */
  unpaywallEmail?: string;

}

/**
 * Legal-OA-only resolver/downloader. Sources, per record: Europe PMC (DOI to
 * PMCID to PMC PDF), Unpaywall oa_locations (when a contact email is
 * configured), arXiv, bioRxiv/medRxiv, then caller-supplied candidate URLs.
 * Every outbound request goes through the shared HostRateLimiter, so hosts
 * are spaced, capped, and paused after HTTP 403/429 without disabling any
 * other host.
 */
export class OaAdapter implements FulltextAdapter {
  private readonly http: SafeHttpClient;

  constructor(private readonly opts: OaAdapterOptions) {
    this.http = new SafeHttpClient(opts);
  }

  providerNames(): string[] {
    const names: CandidateProvider[] = ['pmc'];
    if (this.opts.unpaywallEmail) names.push('unpaywall');
    names.push('arxiv', 'biorxiv-medrxiv', 'candidate-oa-url');
    return names;
  }

  rateLimitPolicy(): Record<string, unknown> {
    return {
      per_host: {
        min_interval_ms: this.http.limiter.policy.minIntervalMs,
        hourly_cap: this.http.limiter.policy.hourlyCapPerHost,
        daily_cap: this.http.limiter.policy.dailyCapPerHost,
      },
      total: { hourly_cap: this.http.limiter.policy.hourlyCapTotal, daily_cap: this.http.limiter.policy.dailyCapTotal },
      blocked_host_cooldown_ms: this.http.limiter.policy.blockedHostCooldownMs,
      on_http_403_or_429: 'pause that host for the cooldown window and continue with other hosts',
    };
  }

  drainRateLimitWarnings(): string[] { return this.http.limiter.drainWarnings(); }

  async resolveCandidates(record: FetchRecord): Promise<Candidate[]> {
    const candidates: Candidate[] = [];
    if (record.doi) {
      const doi = normalizeDoi(record.doi);
      candidates.push(...await this.pmcCandidates(doi).catch(() => []));
      candidates.push(...await this.unpaywallCandidates(doi).catch(() => []));
      const arxivId = arxivIdFromDoi(doi);
      if (arxivId) candidates.push(this.arxivCandidate(arxivId));
    }
    const arxivId = (record.arxivId ? normalizeArxivId(record.arxivId) : null) ?? arxivIdFromRepository(record.repositoryId ?? '');
    if (arxivId) candidates.push(this.arxivCandidate(arxivId));
    if (record.doi) candidates.push(...await this.rxivCandidates(record).catch(() => []));
    for (const url of record.candidateUrls) {
      candidates.push({
        provider: 'candidate-oa-url', url, accessMode: 'open_access_http',
        documentVersion: 'unknown', fileRole: classifyUrl(new URL(url)),
      });
    }
    const seen = new Set<string>();
    return candidates.filter((candidate) => {
      if (seen.has(candidate.url)) return false;
      seen.add(candidate.url);
      return true;
    });
  }

  async download(candidate: Candidate): Promise<DownloadedPdf> {
    return this.http.get(candidate.url, 'application/pdf,application/octet-stream;q=0.8,*/*;q=0.1', this.opts.maxBytes, {
      pdf: true, institutional: candidate.accessMode === 'direct_entitled_network',
    });
  }

  /** Runs a bounded, rate-limited JSON request. */
  private async getJson(url: string): Promise<any> {
    const { bytes } = await this.http.get(url, 'application/json', 1_000_000);
    return JSON.parse(new TextDecoder().decode(bytes));
  }

  private arxivCandidate(arxivId: string): Candidate {
    return {
      provider: 'arxiv', url: `https://arxiv.org/pdf/${arxivId}`, accessMode: 'open_access_http',
      documentVersion: 'preprint', fileRole: 'main_article',
    };
  }

  private async pmcCandidates(doi: string): Promise<Candidate[]> {
    const endpoint = `https://www.ebi.ac.uk/europepmc/webservices/rest/search?query=${encodeURIComponent(`DOI:${doi}`)}&format=json&pageSize=1`;
    const payload: any = await this.getJson(endpoint);
    const pmcid = String(payload?.resultList?.result?.[0]?.pmcid ?? '').trim();
    if (!/^PMC\d+$/i.test(pmcid)) return [];
    return [{
      provider: 'pmc', url: `https://pmc.ncbi.nlm.nih.gov/articles/${pmcid}/pdf/`,
      accessMode: 'open_access_http', documentVersion: 'unknown', fileRole: 'main_article',
    }];
  }

  /** Unpaywall oa_locations with a direct PDF URL, best-first as returned by the API. */
  private async unpaywallCandidates(doi: string): Promise<Candidate[]> {
    if (!this.opts.unpaywallEmail) return [];
    const payload: any = await this.getJson(`https://api.unpaywall.org/v2/${encodeURIComponent(doi)}?email=${encodeURIComponent(this.opts.unpaywallEmail)}`);
    const locations: any[] = Array.isArray(payload?.oa_locations) ? payload.oa_locations : [];
    return locations
      .filter((location) => typeof location?.url_for_pdf === 'string' && URL.canParse(location.url_for_pdf))
      .map((location) => ({
        provider: 'unpaywall' as const,
        url: String(location.url_for_pdf).trim(),
        accessMode: (location.host_type === 'publisher' ? 'publisher_open_access' : 'open_access_http') as Candidate['accessMode'],
        documentVersion: unpaywallVersion(location.version),
        fileRole: classifyUrl(new URL(location.url_for_pdf)),
      }));
  }

  /**
   * bioRxiv/medRxiv preprint PDFs. A repository_id with an explicit server
   * prefix builds the documented `content/<doi>v1.full.pdf` URL directly; a
   * bare 10.1101 DOI asks the public api.biorxiv.org details endpoint which
   * server hosts it (and its latest version) before building the same URL.
   */
  private async rxivCandidates(record: FetchRecord): Promise<Candidate[]> {
    const explicit = record.repositoryId ? rxivServerFromRepository(record.repositoryId) : null;
    if (explicit) return [this.rxivCandidate(explicit.server, explicit.doi, 1)];
    const doi = normalizeDoi(record.doi ?? '');
    if (!RXIV_DOI.test(doi)) return [];
    for (const server of ['biorxiv', 'medrxiv'] as const) {
      const payload: any = await this.getJson(`https://api.biorxiv.org/details/${server}/${doi}`);
      const collection: any[] = Array.isArray(payload?.collection) ? payload.collection : [];
      if (!collection.length) continue;
      const versions = collection.map((entry) => Number(entry?.version)).filter((version) => Number.isInteger(version) && version >= 1);
      const latest = versions.length ? Math.max(...versions) : 1;
      return [this.rxivCandidate(server, doi, latest)];
    }
    return [];
  }

  private rxivCandidate(server: RxivServer, doi: string, version: number): Candidate {
    return {
      provider: 'biorxiv-medrxiv',
      url: `https://www.${server}.org/content/${doi}v${version}.full.pdf`,
      accessMode: 'open_access_http', documentVersion: 'preprint', fileRole: 'main_article',
    };
  }
}

export { DEFAULT_RATE_LIMIT_POLICY };
