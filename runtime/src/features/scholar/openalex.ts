import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import type { RateLimitedFetcher } from '../../api/http.js';
import {
  defaultAcademicResearchConfigFile,
  legacyAcademicResearchConfigFiles,
} from '../../lib/env-files.js';

export interface ScholarWork {
  title?: string;
  doi?: string;
  year?: number;
  authors: string[];
  citationCount?: number;
  openalexId?: string;
  venue?: string;
  inLibrary?: boolean;
}

const BASE = 'https://api.openalex.org';

/**
 * Resolve OPENALEX_API_KEY from the environment or the workbench
 * academic-research.json (`openalex_api_key`), matching onboarding storage.
 */
export function resolveOpenAlexApiKey(
  env: NodeJS.ProcessEnv = process.env,
  platform = process.platform,
  home = homedir(),
): string | null {
  const envValue = env.OPENALEX_API_KEY?.trim();
  if (envValue) return envValue;
  const candidates = [
    env.AI4S_ACADEMIC_CONFIG_FILE?.trim() || defaultAcademicResearchConfigFile(env, platform, home),
    ...legacyAcademicResearchConfigFiles(env, platform, home),
  ];
  for (const candidate of candidates) {
    if (!candidate || !existsSync(candidate)) continue;
    try {
      const config = JSON.parse(readFileSync(candidate, 'utf8')) as Record<string, unknown>;
      const value = String(config.openalex_api_key ?? '').trim();
      if (value) return value;
    } catch {
      // Unreadable or invalid JSON: fall through.
    }
  }
  return null;
}

function stripDoi(doi: string): string {
  return doi.replace(/^https?:\/\/(dx\.)?doi\.org\//i, '').trim();
}

function bareId(id: string): string {
  return id.replace('https://openalex.org/', '');
}

function chunk<T>(arr: T[], n: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < arr.length; i += n) out.push(arr.slice(i, i + n));
  return out;
}

export class OpenAlexClient {
  constructor(
    private readonly fetcher: RateLimitedFetcher,
    private readonly mailto?: string,
    private readonly apiKey?: string,
  ) {}

  private authParam(extra = ''): string {
    const parts: string[] = [];
    if (this.apiKey) parts.push(`api_key=${encodeURIComponent(this.apiKey)}`);
    else if (this.mailto) parts.push(`mailto=${encodeURIComponent(this.mailto)}`);
    const m = parts.join('&');
    if (extra && m) return `?${extra}&${m}`;
    if (extra) return `?${extra}`;
    if (m) return `?${m}`;
    return '';
  }

  private async getJson(url: string): Promise<any> {
    const res = await this.fetcher.fetch(url, { method: 'GET' }, { maxRetries: 1 });
    if (!res.ok) throw new Error(`OpenAlex ${res.status} for ${url}`);
    return res.json();
  }

  normalize(w: any): ScholarWork {
    return {
      title: w.display_name ?? w.title,
      doi: w.doi ? stripDoi(w.doi) : undefined,
      year: w.publication_year,
      authors: (w.authorships ?? [])
        .map((a: any) => a.author?.display_name)
        .filter(Boolean)
        .slice(0, 10),
      citationCount: w.cited_by_count,
      openalexId: w.id ? bareId(w.id) : undefined,
      venue: w.primary_location?.source?.display_name ?? w.host_venue?.display_name,
    };
  }

  /** Fetch a work by DOI or OpenAlex id. Returns the raw work object. */
  async work(doiOrId: string): Promise<any> {
    const path = /^10\./.test(doiOrId) || /doi\.org/i.test(doiOrId)
      ? `works/doi:${stripDoi(doiOrId)}`
      : `works/${bareId(doiOrId)}`;
    return this.getJson(`${BASE}/${path}${this.authParam()}`);
  }

  /** Resolve many OpenAlex ids to normalized works. */
  async worksByIds(ids: string[]): Promise<ScholarWork[]> {
    const out: ScholarWork[] = [];
    for (const group of chunk(ids.map(bareId), 50)) {
      if (!group.length) continue;
      const filter = `filter=openalex_id:${group.join('|')}&per-page=50`;
      const json = await this.getJson(`${BASE}/works${this.authParam(filter)}`);
      for (const w of json.results ?? []) out.push(this.normalize(w));
    }
    return out;
  }

  /** Works that cite the given OpenAlex id. */
  async citedBy(openalexId: string, perPage = 25): Promise<ScholarWork[]> {
    const filter = `filter=cites:${bareId(openalexId)}&per-page=${Math.min(perPage, 200)}&sort=cited_by_count:desc`;
    const json = await this.getJson(`${BASE}/works${this.authParam(filter)}`);
    return (json.results ?? []).map((w: any) => this.normalize(w));
  }
}
