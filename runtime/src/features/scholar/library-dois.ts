import type { ToolContext } from '../../registry/registry.js';
import { normalizeDoi } from './graph.js';

/** Zotero's item page size. Larger pages are rejected by the API. */
export const LIBRARY_DOI_PAGE_SIZE = 100;
const MAX_LIB_ITEMS = 5000;
const WAVE = 4;
/** How long a version-less library snapshot may be reused. */
const UNVERSIONED_TTL_MS = 60_000;

/** The saved top-level item a library identifier points at, kept small for tool output. */
export interface LibraryItemEntry {
  key: string;
  title: string;
  itemType?: string;
}

/**
 * Exact-identifier index of top-level library items: normalized DOI -> item and
 * digit PMID -> item. DOIs come from the item's DOI field (bare or doi.org URL);
 * PMIDs come from a direct PMID field or a `PMID: <digits>` line in Extra.
 */
export interface LibraryIdentifierIndex {
  dois: Map<string, LibraryItemEntry>;
  pmids: Map<string, LibraryItemEntry>;
}

interface IndexCacheEntry {
  version: number;
  index: LibraryIdentifierIndex;
  doiSet: Set<string>;
  at: number;
}

let cache = new WeakMap<ToolContext, IndexCacheEntry>();

/** Drop cached identifier indexes. Tests use this so cases do not share a context. */
export function clearLibraryDoiCache(): void {
  cache = new WeakMap();
}

function itemKey(item: any): string {
  const key = item?.key ?? item?.data?.key;
  return key ? String(key) : '';
}

/** A small entry for tool output; null when an item has no usable key. */
function entryOf(item: any): LibraryItemEntry | null {
  const data = item?.data ?? item;
  const key = itemKey(item);
  if (!key) return null;
  return { key, title: String(data?.title ?? ''), itemType: data?.itemType };
}

/** A direct PMID field, or a `PMID: <digits>` line in Extra (same rule as the duplicate detector). */
function extractPmid(data: any): string {
  const direct = String(data?.PMID ?? data?.pmid ?? '').match(/\d{5,}/)?.[0];
  if (direct) return direct;
  return String(data?.extra ?? '').match(/(?:^|\n)\s*PMID\s*:\s*(\d{5,})/i)?.[1] ?? '';
}

function collectIdentifiers(index: LibraryIdentifierIndex, items: any[]): void {
  for (const item of items) {
    const entry = entryOf(item);
    if (!entry) continue;
    const data = item?.data ?? item;
    const rawDoi = data?.DOI ?? item?.DOI;
    if (rawDoi) {
      const doi = normalizeDoi(String(rawDoi));
      if (doi && !index.dois.has(doi)) index.dois.set(doi, entry);
    }
    const pmid = extractPmid(data);
    if (pmid && !index.pmids.has(pmid)) index.pmids.set(pmid, entry);
  }
}

/**
 * Ingest one page. Returns true when paging should stop: an empty page, or a
 * page whose item keys were all seen already (the API ignored `start` and is
 * repeating the first page).
 */
function ingestPage(
  page: { data?: any[]; totalResults?: number; lastModifiedVersion?: number },
  index: LibraryIdentifierIndex,
  seenKeys: Set<string>,
  state: { total: number; version: number },
): boolean {
  if (page.lastModifiedVersion && page.lastModifiedVersion > 0) state.version = page.lastModifiedVersion;
  if (Number.isFinite(page.totalResults)) state.total = page.totalResults as number;
  const items = page.data ?? [];
  if (!items.length) return true;
  collectIdentifiers(index, items);
  const keys = items.map(itemKey).filter(Boolean);
  if (keys.length !== items.length) return false;
  const added = keys.filter((key) => !seenKeys.has(key));
  for (const key of keys) seenKeys.add(key);
  return added.length === 0;
}

async function indexCacheEntry(ctx: ToolContext): Promise<IndexCacheEntry> {
  const cached = cache.get(ctx);
  if (cached) {
    if (cached.version > 0) {
      const probe = await ctx.router.searchItems({ limit: 1, top: true });
      if (probe.lastModifiedVersion === cached.version) return cached;
    } else if (Date.now() - cached.at < UNVERSIONED_TTL_MS) {
      return cached;
    }
  }

  const index: LibraryIdentifierIndex = { dois: new Map(), pmids: new Map() };
  const seenKeys = new Set<string>();
  const state = { total: Number.POSITIVE_INFINITY, version: 0 };
  const first = await ctx.router.searchItems({ limit: LIBRARY_DOI_PAGE_SIZE, start: 0, top: true });
  let stop = ingestPage(first, index, seenKeys, state);
  let start = LIBRARY_DOI_PAGE_SIZE;

  while (!stop && start < state.total && start < MAX_LIB_ITEMS) {
    const starts: number[] = [];
    for (let i = 0; i < WAVE && start < state.total && start < MAX_LIB_ITEMS; i += 1) {
      starts.push(start);
      start += LIBRARY_DOI_PAGE_SIZE;
    }
    const pages = await Promise.all(
      starts.map((pageStart) => ctx.router.searchItems({ limit: LIBRARY_DOI_PAGE_SIZE, start: pageStart, top: true })),
    );
    for (const page of pages) {
      if (ingestPage(page, index, seenKeys, state)) {
        stop = true;
        break;
      }
    }
  }

  const entry: IndexCacheEntry = {
    version: state.version,
    index,
    doiSet: new Set(index.dois.keys()),
    at: Date.now(),
  };
  cache.set(ctx, entry);
  return entry;
}

/**
 * DOIs of top-level library items.
 *
 * A scholar call only needs to know which of a handful of result DOIs are
 * already saved. Scanning every child note, attachment, and annotation (up to
 * 5,000 items) on each call is what made `zotero_scholar` exceed the tool
 * timeout. This reads top-level items only, stops if a page repeats, and
 * reuses the set while the library version is unchanged.
 */
export async function libraryDoiSet(ctx: ToolContext): Promise<Set<string>> {
  return (await indexCacheEntry(ctx)).doiSet;
}

/**
 * Exact DOI/PMID index of top-level library items, sharing the same snapshot
 * cache as the scholar path: one paged scan, reused while the library version
 * is unchanged. Read-only; `zotero_lookup_identifiers` reports from it.
 */
export async function libraryIdentifierIndex(ctx: ToolContext): Promise<LibraryIdentifierIndex> {
  return (await indexCacheEntry(ctx)).index;
}
