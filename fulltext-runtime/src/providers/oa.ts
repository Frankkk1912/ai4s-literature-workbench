import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { FulltextError } from '../errors.js';
import { DEFAULT_RATE_LIMIT_POLICY, HostRateLimiter, type RateLimitPolicy } from '../lib/rate-limit.js';
import type { Candidate, CandidateProvider, DownloadedPdf, DocumentVersion, FetchRecord, FulltextAdapter } from '../domain.js';

function privateAddress(address: string): boolean {
  if (isIP(address) === 4) {
    const [a, b] = address.split('.').map(Number);
    return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254)
      || (a === 172 && b !== undefined && b >= 16 && b <= 31)
      || (a === 192 && b === 168) || (a === 100 && b !== undefined && b >= 64 && b <= 127);
  }
  const lower = address.toLowerCase();
  return lower === '::1' || lower.startsWith('fe80:') || lower.startsWith('fc') || lower.startsWith('fd');
}

type LookupLike = (hostname: string) => Promise<Array<{ address: string }>>;

async function assertSafeUrl(value: string, lookupImpl: LookupLike): Promise<URL> {
  const url = new URL(value);
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || !url.hostname) {
    throw new FulltextError('UNSAFE_DOWNLOAD_URL', 'Candidate URL must be an unauthenticated http(s) URL.');
  }
  if (url.hostname.toLowerCase() === 'localhost') throw new FulltextError('UNSAFE_DOWNLOAD_URL', 'Localhost is not a permitted download target.');
  if (isIP(url.hostname)) {
    if (privateAddress(url.hostname)) throw new FulltextError('UNSAFE_DOWNLOAD_URL', 'Private-network download targets are not permitted.');
    return url;
  }
  const addresses = await lookupImpl(url.hostname);
  if (!addresses.length || addresses.some((entry) => privateAddress(entry.address))) {
    throw new FulltextError('UNSAFE_DOWNLOAD_URL', 'Candidate host resolves to an unsafe network address.');
  }
  return url;
}

type FetchLike = (input: URL, init?: RequestInit) => Promise<Response>;

async function fetchWithRedirects(value: string, timeoutMs: number, maxBytes: number, accept: string, fetchImpl: FetchLike, lookupImpl: LookupLike): Promise<Response> {
  let url = await assertSafeUrl(value, lookupImpl);
  for (let attempt = 0; attempt < 6; attempt += 1) {
    const signal = AbortSignal.timeout(timeoutMs);
    const response = await fetchImpl(url, {
      method: 'GET', redirect: 'manual', signal,
      headers: { Accept: accept, 'User-Agent': 'AI4S-Literature-Fulltext-MCP/0.1' },
    });
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get('location');
      if (!location) throw new FulltextError('PUBLISHER_ROUTE_CHANGED', 'Download redirect did not provide a target.');
      url = await assertSafeUrl(new URL(location, url).toString(), lookupImpl);
      continue;
    }
    const length = Number(response.headers.get('content-length'));
    if (Number.isFinite(length) && length > maxBytes) {
      throw new FulltextError('DOWNLOAD_TOO_LARGE', `PDF response exceeds the configured ${Math.floor(maxBytes / 1024 / 1024)} MiB limit.`);
    }
    if (response.status === 429 || response.status === 403) {
      // 403/429 usually mean the publisher is throttling or blocking this
      // network address; treat both as a per-host backoff instead of trying
      // harder, so the workstation IP is not burned.
      throw new FulltextError('RATE_LIMITED', `OA host ${url.hostname} returned HTTP ${response.status}; this host is being paused to protect the local network address.`);
    }
    if (!response.ok) throw new FulltextError('NO_OPEN_ACCESS_COPY', `OA provider returned HTTP ${response.status}.`);
    return response;
  }
  throw new FulltextError('PUBLISHER_ROUTE_CHANGED', 'Download exceeded the safe redirect limit.');
}

function classifyUrl(value: string): Candidate['fileRole'] {
  const path = new URL(value).pathname.toLowerCase();
  if (/supplement|supporting[-_]?info|supp[-_]/.test(path)) return 'supplement';
  if (/correction|erratum|corrigendum/.test(path)) return 'correction';
  return 'main_article';
}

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

export interface OaAdapterOptions {
  timeoutMs: number;
  maxBytes: number;
  /**
   * Unpaywall documents a required contact email on its public API. When no
   * email is configured the Unpaywall source is skipped (and the remaining
   * legal OA sources still run) instead of calling it anonymously.
   */
  unpaywallEmail?: string;
  /** Overrides for the default outbound rate-limit policy. */
  rateLimit?: Partial<RateLimitPolicy>;
  /** Optional DNS resolver override so unit tests never touch the network. */
  lookupImpl?: LookupLike;
  fetchImpl?: FetchLike;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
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
  private readonly limiter: HostRateLimiter;
  private readonly fetchImpl: FetchLike;
  private readonly lookupImpl: LookupLike;

  constructor(private readonly opts: OaAdapterOptions) {
    this.limiter = new HostRateLimiter({ policy: opts.rateLimit, now: opts.now, sleep: opts.sleep });
    // The default is the global fetch itself; every call site passes a URL
    // that has already cleared assertSafeUrl (protocol, no credentials, no
    // localhost, no private-network targets, re-checked on every redirect).
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.lookupImpl = opts.lookupImpl ?? ((hostname) => lookup(hostname, { all: true, verbatim: true }));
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
        min_interval_ms: this.limiter.policy.minIntervalMs,
        hourly_cap: this.limiter.policy.hourlyCapPerHost,
        daily_cap: this.limiter.policy.dailyCapPerHost,
      },
      total: { hourly_cap: this.limiter.policy.hourlyCapTotal, daily_cap: this.limiter.policy.dailyCapTotal },
      blocked_host_cooldown_ms: this.limiter.policy.blockedHostCooldownMs,
      on_http_403_or_429: 'pause that host for the cooldown window and continue with other hosts',
    };
  }

  drainRateLimitWarnings(): string[] { return this.limiter.drainWarnings(); }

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
        documentVersion: 'unknown', fileRole: classifyUrl(url),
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
    const url = new URL(candidate.url);
    try {
      const response = await this.limiter.run(url.hostname, () => fetchWithRedirects(candidate.url, this.opts.timeoutMs, this.opts.maxBytes, 'application/pdf,application/octet-stream;q=0.8,*/*;q=0.1', this.fetchImpl, this.lookupImpl));
      const bytes = new Uint8Array(await response.arrayBuffer());
      if (bytes.byteLength > this.opts.maxBytes) throw new FulltextError('DOWNLOAD_TOO_LARGE', 'Downloaded PDF exceeds the configured size limit.');
      return { bytes, contentType: response.headers.get('content-type') };
    } catch (error) {
      if (error instanceof FulltextError && error.code === 'RATE_LIMITED') {
        // Pause the offending host only; other hosts keep working.
        this.limiter.reportBlocked(url.hostname, `Host ${url.hostname} was paused after a rate-limit or access-denied response (${error.message})`);
      }
      throw error;
    }
  }

  /** Runs one rate-limited JSON GET and parses the response body. */
  private async getJson(url: string): Promise<any> {
    const host = new URL(url).hostname;
    const response = await this.limiter.run(host, () => fetchWithRedirects(url, this.opts.timeoutMs, 1_000_000, 'application/json', this.fetchImpl, this.lookupImpl));
    return response.json();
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
      .filter((location) => typeof location?.url_for_pdf === 'string' && location.url_for_pdf.trim())
      .map((location) => ({
        provider: 'unpaywall' as const,
        url: String(location.url_for_pdf).trim(),
        accessMode: (location.host_type === 'publisher' ? 'publisher_open_access' : 'open_access_http') as Candidate['accessMode'],
        documentVersion: unpaywallVersion(location.version),
        fileRole: classifyUrl(String(location.url_for_pdf)),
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
