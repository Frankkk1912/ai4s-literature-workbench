import { describe, it, expect, vi, beforeEach } from 'vitest';
import { clearLibraryDoiCache } from '../../src/features/scholar/library-dois.js';
import lookupIdentifiers from '../../src/tools/lookup-identifiers.js';

beforeEach(() => clearLibraryDoiCache());

/** A small mocked library: one item with a doi.org-URL DOI, one with a PMID Extra line,
 * one with a direct PMID field, and nothing else. */
function libraryCtx(version = 4) {
  const library = [
    { key: 'DOIITEM1', data: { itemType: 'journalArticle', title: 'CMLS paper', DOI: 'https://doi.org/10.1000/cmls' } },
    { key: 'PMIDITEM', data: { itemType: 'journalArticle', title: 'PubMed paper', DOI: '', extra: 'PMID: 39336990\na saved note' } },
    { key: 'DIRECTPM', data: { itemType: 'journalArticle', title: 'Direct PMID item', PMID: '12345678' } },
  ];
  const searchItems = vi.fn(async (query: { start?: number; limit?: number; top?: boolean }) => {
    expect(query.top).toBe(true);
    const start = query.start ?? 0;
    const limit = query.limit ?? 100;
    return { data: library.slice(start, start + limit), totalResults: library.length, lastModifiedVersion: version };
  });
  return {
    searchItems,
    ctx: {
      router: { searchItems, updateItem: vi.fn(async () => { throw new Error('must never write'); }) },
    } as any,
  };
}

type Result = {
  identifier: string;
  normalized?: string;
  type: string;
  found: boolean;
  item: { key: string; title: string; itemType?: string } | null;
};

describe('zotero_lookup_identifiers', () => {
  it('is read-only and takes only a bounded identifier batch', () => {
    expect(lookupIdentifiers.annotations?.readOnlyHint).toBe(true);
    expect(Object.keys(lookupIdentifiers.inputSchema)).toEqual(['identifiers']);
  });

  it('matches DOIs exactly, whether bare, doi:-prefixed, or a doi.org URL', async () => {
    const { ctx } = libraryCtx();
    const body = (await lookupIdentifiers.handler({ identifiers: ['10.1000/cmls', 'doi:10.1000/cmls', 'https://doi.org/10.1000/cmls'] }, ctx))
      .structuredContent as { results: Result[]; found: number; total: number };
    expect(body.found).toBe(3);
    for (const result of body.results) {
      expect(result.type).toBe('doi');
      expect(result.normalized).toBe('10.1000/cmls');
      expect(result.item).toMatchObject({ key: 'DOIITEM1', title: 'CMLS paper', itemType: 'journalArticle' });
    }
  });

  it('matches PMIDs with and without the pmid: prefix, from Extra and from a direct field', async () => {
    const { ctx } = libraryCtx();
    const body = (await lookupIdentifiers.handler({ identifiers: ['39336990', 'pmid:39336990', 'PMID: 12345678'] }, ctx))
      .structuredContent as { results: Result[]; found: number };
    expect(body.results[0]).toMatchObject({ type: 'pmid', normalized: '39336990', found: true, item: { key: 'PMIDITEM' } });
    expect(body.results[1]).toMatchObject({ type: 'pmid', normalized: '39336990', found: true });
    expect(body.results[2]).toMatchObject({ type: 'pmid', normalized: '12345678', found: true, item: { key: 'DIRECTPM' } });
  });

  it('reports unknown identifiers as not found and malformed ones as invalid, never as keyword matches', async () => {
    const { ctx } = libraryCtx();
    const body = (await lookupIdentifiers.handler(
      { identifiers: ['10.9/missing', '999999999', 'not-an-identifier', 'https://example.com/paper'] },
      ctx,
    )).structuredContent as { results: Result[]; found: number };
    expect(body.found).toBe(0);
    expect(body.results[0]).toMatchObject({ type: 'doi', found: false, item: null });
    expect(body.results[1]).toMatchObject({ type: 'pmid', found: false, item: null });
    expect(body.results[2]).toMatchObject({ type: 'invalid', found: false });
    expect(body.results[3]).toMatchObject({ type: 'invalid', found: false });
  });

  it('never writes and reuses the cached snapshot while the library version is unchanged', async () => {
    const { searchItems, ctx } = libraryCtx();
    await lookupIdentifiers.handler({ identifiers: ['10.1000/cmls', '39336990'] }, ctx);
    expect(ctx.router.updateItem).not.toHaveBeenCalled();
    // The library fits in one page.
    expect(searchItems).toHaveBeenCalledTimes(1);
    await lookupIdentifiers.handler({ identifiers: ['pmid:39336990'] }, ctx);
    // Second call: one version probe only, then the cached snapshot.
    expect(searchItems).toHaveBeenCalledTimes(2);
    expect(searchItems.mock.calls[1][0]).toMatchObject({ limit: 1, top: true });
    await lookupIdentifiers.handler({ identifiers: ['10.1000/cmls'] }, ctx);
    expect(searchItems).toHaveBeenCalledTimes(3);
    expect(ctx.router.updateItem).not.toHaveBeenCalled();
  });

  it('summarizes the batch in one sentence', async () => {
    const { ctx } = libraryCtx();
    const mixed = await lookupIdentifiers.handler({ identifiers: ['10.1000/cmls', '10.9/missing'] }, ctx);
    expect(mixed.content[0]!.text).toBe('1 of 2 identifier(s) are already in the library.');
    const none = await lookupIdentifiers.handler({ identifiers: ['10.9/missing'] }, ctx);
    expect(none.content[0]!.text).toBe('None of the 1 identifier(s) are in the library.');
    const all = await lookupIdentifiers.handler({ identifiers: ['10.1000/cmls'] }, ctx);
    expect(all.content[0]!.text).toBe('All 1 identifier(s) are already in the library.');
  });
});
