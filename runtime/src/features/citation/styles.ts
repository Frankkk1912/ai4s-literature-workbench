import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import embedded from './embedded-csl.json' with { type: 'json' };

/** Human style name -> CSL style id (the filename, without .csl). */
const ALIASES: Record<string, string> = {
  apa: 'apa',
  'apa 7': 'apa',
  'apa 7th': 'apa',
  apa7: 'apa',
  'apa 6th': 'apa-6th-edition',
  ieee: 'ieee',
  vancouver: 'vancouver',
  gbt7714: 'china-national-standard-gb-t-7714-2015-numeric',
  chicago: 'chicago-note-bibliography',
  'chicago note': 'chicago-note-bibliography',
  'chicago author-date': 'chicago-author-date',
  mla: 'modern-language-association',
  'mla 9th': 'modern-language-association',
  nature: 'nature',
  science: 'science',
  harvard: 'harvard-cite-them-right',
  acm: 'association-for-computing-machinery',
  acs: 'american-chemical-society',
  ama: 'american-medical-association',
  apsa: 'american-political-science-association',
  cell: 'cell',
};

export const COMMON_STYLES = Object.keys(ALIASES);

const { 'en-US': enUS, 'zh-CN': zhCN, ...BUNDLED_STYLES } = embedded;
export const BUNDLED_LOCALES = { 'en-US': enUS.xml, 'zh-CN': zhCN.xml };

const STYLE_ID = /^[a-z0-9][a-z0-9-]*$/;
const ZOTERO_STYLE_URL = /^https?:\/\/www\.zotero\.org\/styles\/([a-z0-9][a-z0-9-]*)$/;
const ZOTERO_STYLE_BASE = 'https://www.zotero.org/styles';
const STYLE_BASE = 'https://raw.githubusercontent.com/citation-style-language/styles/master';
const LOCALE_BASE = 'https://raw.githubusercontent.com/citation-style-language/locales/master';

export const INVALID_STYLE = 'Use a CSL style ID (lowercase letters, digits, and hyphens) or a Zotero style URL.';

export function normalizeStyleId(name: string): string | undefined {
  const value = name.trim();
  const alias = value.toLowerCase();
  if (Object.hasOwn(ALIASES, alias)) return ALIASES[alias];
  return ZOTERO_STYLE_URL.exec(value)?.[1] ?? (STYLE_ID.test(value) ? value : undefined);
}

export interface StyleResolverOptions {
  fetchImpl?: typeof fetch;
  styleBase?: string;
  localeBase?: string;
  cacheDir?: string;
}

/** Resolves human style names to CSL ids and fetches (and caches) CSL style + locale XML. */
export class StyleResolver {
  private styleCache = new Map<string, string>();
  private localeCache = new Map<string, string>();
  private readonly fetchImpl: typeof fetch;
  private readonly styleBase: string;
  private readonly localeBase: string;
  private readonly cacheDir?: string;

  constructor(opts: StyleResolverOptions = {}) {
    this.fetchImpl = opts.fetchImpl ?? (globalThis.fetch as typeof fetch);
    this.styleBase = opts.styleBase ?? STYLE_BASE;
    this.localeBase = opts.localeBase ?? LOCALE_BASE;
    this.cacheDir = opts.cacheDir;
  }

  resolveId(name: string): string {
    const id = normalizeStyleId(name);
    if (!id) throw new Error(INVALID_STYLE);
    return id;
  }

  async fetchStyle(id: string): Promise<string> {
    if (!STYLE_ID.test(id)) throw new Error(INVALID_STYLE);
    return this.resolveStyle(id, new Set());
  }

  private async resolveStyle(id: string, visited: Set<string>): Promise<string> {
    if (Object.hasOwn(BUNDLED_STYLES, id)) return BUNDLED_STYLES[id as keyof typeof BUNDLED_STYLES].xml;
    const cached = this.styleCache.get(id);
    if (cached !== undefined) return cached;
    if (visited.has(id)) throw new Error(`Circular CSL parent reference at style "${id}".`);
    visited.add(id);

    const path = this.cacheDir ? join(this.cacheDir, `${id}.csl`) : undefined;
    let xml = path ? await readFile(path, 'utf8').catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
    }) : undefined;
    if (xml === undefined) {
      xml = await this.downloadStyle(id);
      const parent = this.parentId(xml);
      if (parent) xml = await this.resolveStyle(parent, visited);
      if (this.cacheDir && path) {
        await mkdir(this.cacheDir, { recursive: true, mode: 0o700 });
        const temporary = `${path}.${randomUUID()}.tmp`;
        try {
          await writeFile(temporary, xml, { flag: 'wx', mode: 0o600 });
          await rename(temporary, path);
        } finally {
          await rm(temporary, { force: true });
        }
      }
    }
    this.styleCache.set(id, xml);
    return xml;
  }

  private async downloadStyle(id: string): Promise<string> {
    const urls = [
      `${ZOTERO_STYLE_BASE}/${id}`,
      `${this.styleBase}/${id}.csl`,
      `${this.styleBase}/dependent/${id}.csl`,
    ];
    for (const url of urls) {
      try {
        const res = await this.fetchImpl(url, { signal: AbortSignal.timeout(5_000) });
        if (!res.ok) continue;
        const xml = await res.text();
        if (/<style\b[^>]*\bxmlns=["']http:\/\/purl\.org\/net\/xbiblio\/csl["'][^>]*>[\s\S]*<\/style>\s*$/u.test(xml)) return xml;
      } catch {
        // Try the next source if the request or response body fails.
      }
    }
    throw new Error(`Could not fetch CSL style "${id}" from Zotero or the CSL repository. Check the style ID and your connection. Bundled offline styles: ${Object.keys(BUNDLED_STYLES).join(', ')}.`);
  }

  async fetchLocale(lang = 'en-US'): Promise<string> {
    if (this.localeCache.has(lang)) return this.localeCache.get(lang)!;
    const res = await this.fetchImpl(`${this.localeBase}/locales-${lang}.xml`);
    if (!res.ok) {
      if (lang !== 'en-US') return this.fetchLocale('en-US');
      throw new Error(`CSL locale "${lang}" not found (HTTP ${res.status}).`);
    }
    const xml = await res.text();
    this.localeCache.set(lang, xml);
    return xml;
  }

  private parentId(xml: string): string | null {
    const link = xml.match(/<link\b[^>]*\srel=(["'])independent-parent\1[^>]*>/u);
    if (!link) return null;
    const href = link[0].match(/\shref=(["'])(.*?)\1/u)?.[2];
    const id = href && ZOTERO_STYLE_URL.exec(href)?.[1];
    if (!id) throw new Error('Invalid independent-parent URL in CSL style.');
    return id;
  }
}
