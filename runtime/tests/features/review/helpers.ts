import { readFile } from 'node:fs/promises';
import { vi } from 'vitest';
import type { LibraryRef } from '../../../src/api/web-client.js';
import { StyleResolver } from '../../../src/features/citation/styles.js';
import { goldFixtureSchema, type ReviewProject } from '../../../src/features/review/schemas.js';
import { initReviewProject, reviewDirectory } from '../../../src/features/review/project.js';
import type { ToolContext } from '../../../src/registry/registry.js';

export const fixture = (name: string) => new URL(`../../fixtures/review/${name}`, import.meta.url);
export const gold = goldFixtureSchema.parse(JSON.parse(await readFile(fixture('gold.json'), 'utf8'))).fixtures;

export function article(key: string, data: Record<string, unknown> = {}, version = 1) {
  return { key, version, data: { itemType: 'journalArticle', title: `Article ${key}`, ...data } };
}

export function pdf(key: string, data: Record<string, unknown> = {}, length?: number) {
  return {
    key, version: 1, links: { enclosure: { length } },
    data: { itemType: 'attachment', contentType: 'application/pdf', linkMode: 'imported_file', ...data },
  };
}

export function reviewMock(dataDir: string, options: { local?: boolean; collections?: any[] } = {}) {
  const library: LibraryRef = { type: 'user', id: options.local ? 0 : 123 };
  const items = new Map<string, any>();
  const inCollection = new Map<string, any[]>();
  const children = new Map<string, any[]>();
  const pdfFiles = new Map<string, Uint8Array>();
  const cloudText = new Map<string, { content: string; totalPages?: number; indexedPages?: number }>();
  const page = (rows: any[], query: { start?: number; limit?: number }) => ({
    data: rows.slice(query.start ?? 0, (query.start ?? 0) + (query.limit ?? 100)),
    totalResults: rows.length,
    lastModifiedVersion: 1,
  });
  const router = {
    defaultLibrary: () => library,
    getItem: vi.fn(async (key: string) => items.get(key)),
    searchItems: vi.fn(async (query: { collectionKey: string; start?: number; limit?: number }) =>
      page(inCollection.get(query.collectionKey) ?? [], query)),
    listCollections: vi.fn(async (query: { start?: number; limit?: number }) => page(options.collections ?? [], query)),
    getItemChildren: vi.fn(async (key: string, query: { start?: number; limit?: number }) =>
      ({ ...page(children.get(key) ?? [], query), source: options.local ? 'local' as const : 'cloud' as const })),
  };
  const web = {
    getFullText: vi.fn(async (_lib: LibraryRef, key: string) => cloudText.get(key) ?? null),
    downloadFileBytes: vi.fn(async (_lib: LibraryRef, key: string) => {
      const bytes = pdfFiles.get(key);
      if (!bytes) throw Object.assign(new Error('Not found'), { status: 404 });
      return { bytes };
    }),
  };
  const ctx = {
    router,
    web,
    local: options.local ? {} : undefined,
    capabilities: { localApi: options.local ?? false, cloud: null },
    config: { dataDir },
    styles: new StyleResolver(),
  } as unknown as ToolContext;
  async function init(scope: ReviewProject['scope']) {
    await initReviewProject(dataDir, { slug: 'test-review', question: 'What did the fixtures find?', language: 'en', library, scope });
    return reviewDirectory(dataDir, library, 'test-review');
  }
  return { ctx, library, items, inCollection, children, pdfFiles, cloudText, router, web, init };
}

export const itemsScope = (item_keys: string[]) => ({ collection_key: null, include_subcollections: false, item_keys });
