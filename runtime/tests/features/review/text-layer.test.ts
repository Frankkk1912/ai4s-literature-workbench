import { createHash } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { rankPassages } from '../../../src/features/fulltext/passages.js';
import { extractPdfPages as extractFulltextPages } from '../../../src/features/fulltext/pdf-pages.js';
import { extractPdfPages, getCachedPdfPages, locateQuote, alignCloudFulltext, normalizeForMatch, PAGE_SEPARATOR } from '../../../src/features/review/text-layer.js';
import { goldFixtureSchema } from '../../../src/features/review/schemas.js';
import { loadPdfjs } from '../../../src/lib/pdfjs-loader.js';

const fixture = (name: string) => new URL(`../../fixtures/review/${name}`, import.meta.url);
const gold = goldFixtureSchema.parse(JSON.parse(await readFile(fixture('gold.json'), 'utf8')));
const textNames = ['en-single-column.pdf', 'en-two-column.pdf', 'zh-cid.pdf'] as const;

const extracted = new Map<string, Awaited<ReturnType<typeof extractPdfPages>>>();
beforeAll(async () => {
  for (const name of Object.keys(gold.fixtures)) {
    extracted.set(name, await extractPdfPages(await readFile(fixture(name))));
  }
});

describe('review PDF fixtures', () => {
  it('meets the physical page hit rate and checks all gold labels, paragraphs and offsets', () => {
    let totalHits = 0;
    let totalQuotes = 0;
    const rates: { name: string; hits: number; count: number }[] = [];
    const results = [];
    for (const name of textNames) {
      const { pages, text_status, page_labels, content_sha256 } = extracted.get(name)!;
      const expected = gold.fixtures[name];
      expect(text_status).toBe(expected.expect);
      expect(pages).toHaveLength(3);
      expect(page_labels).toEqual(expected.quotes.reduce<string[]>((labels, entry) => {
        labels[entry.page - 1] = entry.page_label;
        return labels;
      }, []));
      expect(content_sha256).toMatch(/^[a-f0-9]{64}$/);
      const text = pages.map((page) => page.text).join(PAGE_SEPARATOR);
      let hits = 0;
      for (const entry of expected.quotes) {
        const located = locateQuote(pages, entry.quote);
        if (located.found && located.page === entry.page) hits++;
        results.push({ name, text, pages, entry, located });
      }
      rates.push({ name, hits, count: expected.quotes.length });
      totalHits += hits;
      totalQuotes += expected.quotes.length;
    }
    rates.push({ name: 'overall', hits: totalHits, count: totalQuotes });
    for (const { name, hits, count } of rates) console.log(`${name} page hits ${hits}/${count} (${(100 * hits / count).toFixed(0)}%)`);
    for (const { name, hits, count } of rates) expect(hits / count, name).toBeGreaterThanOrEqual(0.95);

    for (const { name, text, pages, entry, located } of results) {
      expect(located, name).toMatchObject({
        found: true, page_label: entry.page_label, paragraph: entry.paragraph,
      });
      if (located.found) {
        const page = pages[located.page - 1]!;
        const raw = text.slice(located.char_start, located.char_end);
        expect(raw).toBe(page.text.slice(located.page_char_start, located.page_char_end));
        expect(normalizeForMatch(raw)).toBe(normalizeForMatch(entry.quote));
        expect(located.page_char_start).toBeGreaterThanOrEqual(page.paragraphs[entry.paragraph - 1]!.char_start);
      }
    }
  });

  it('uses a packed CMap for clean Chinese, while bare pdfjs extracts no text', async () => {
    const { pages } = extracted.get('zh-cid.pdf')!;
    expect(pages[0]!.text).toContain('本研究采用纸质模型记录心力衰竭随访表的填写过程。');
    expect(pages[0]!.text).toContain('先校对填\n写时间');
    expect(pages[2]!.text).toContain('结果显示，统一表头后两组的缺项计数均下降。');

    const bytes = await readFile(fixture('zh-cid.pdf'));
    const fulltextPages = await extractFulltextPages(bytes);
    expect(fulltextPages?.[0]).toBe(pages[0]!.text);

    const pdfjs = await loadPdfjs();
    const task = pdfjs.getDocument({ data: Uint8Array.from(bytes), verbosity: pdfjs.VerbosityLevel.ERRORS });
    try {
      const doc = await task.promise;
      const page = await doc.getPage(1);
      const { items } = await page.getTextContent();
      expect(items.map((item: { str?: string }) => item.str ?? '').join('').trim()).toBe('');
    } finally {
      await task.destroy();
    }
  });

  it('keeps physical pages and default labels for a scan', () => {
    const { pages, page_labels, text_status } = extracted.get('scanned-image-only.pdf')!;
    expect(text_status).toBe(gold.fixtures['scanned-image-only.pdf'].expect);
    expect(page_labels).toEqual(['1', '2', '3']);
    expect(pages.every((page) => page.text === '' && !page.paragraphs.length)).toBe(true);
    expect(locateQuote(pages, 'The settling vessel')).toEqual({ found: false, reason: 'no_text', candidates: [] });
  });

  it('retrieves Chinese passages through the existing BM25 path', async () => {
    const content = extracted.get('zh-cid.pdf')!.pages.map((page) => page.text).join(PAGE_SEPARATOR);
    const passages = await rankPassages({ content, query: '心力衰竭', maxPassages: 3 });
    expect(passages[0]?.text).toContain('心力衰竭随访表');
    expect(passages[0]?.score).toBeGreaterThan(0);
  });
});

describe('quote and cloud locations', () => {
  const name = 'en-single-column.pdf';

  it('distinguishes exact and normalized matches and returns ranked near misses', () => {
    const { pages } = extracted.get(name)!;
    const [exact, wrapped] = gold.fixtures[name].quotes;
    expect(locateQuote(pages, exact!.quote)).toMatchObject({ found: true, match: 'exact' });
    const located = locateQuote(pages, wrapped!.quote);
    expect(located).toMatchObject({ found: true, match: 'normalized', paragraph: 1 });
    if (located.found) expect(pages[0]!.text.slice(located.page_char_start, located.page_char_end)).toContain('interfero-\nmetry');
    const nearMiss = locateQuote(pages, 'A 3-8 minute delay separated the two thermal pulses.');
    expect(nearMiss).toMatchObject({ found: false, reason: 'not_found' });
    if (!nearMiss.found) expect(nearMiss.candidates[0]).toMatchObject({
      page: 1, page_label: '1187', paragraph: 2, text: 'A 3–7 minute delay separated the two thermal pulses.',
    });
  });

  it('matches quotes truncated at a PDF end-of-line hyphen (#12)', () => {
    const pages = [{
      page: 1, page_label: '1', text: 'Biotin switch assays. Cardiomyocytes were harvested in Lysis Buf-\nfer.\n',
      paragraphs: [{ index: 1, char_start: 0, char_end: 72 }],
    }];
    expect(locateQuote(pages, 'Lysis Buf-', { allowShortText: true })).toMatchObject({ found: true });
    expect(locateQuote(pages, 'Lysis Buf-\nfer', { allowShortText: true })).toMatchObject({ found: true });
    expect(locateQuote(pages, 'their left ventricu-', { allowShortText: true })).toMatchObject({ found: false });
  });

  it('maps cloud offsets after changing breaks, whitespace and hyphenation', () => {
    const { pages } = extracted.get(name)!;
    const cloud = pages.map((page) => page.text.replace('interfero-\nmetry', 'interferometry')
      .replace(/\s+/g, ' \t ')
      .replace('calibration', 'calibra-\r\n  tion')).join('\f');
    const aligned = alignCloudFulltext(cloud, pages);
    for (const [word, page, paragraph, value] of [
      ['metry', 1, 1, 'metry'], ['correction', 2, 2, 'correction'], ['tion \t used', 3, 2, 'tion used'],
    ] as const) {
      const start = cloud.indexOf(word);
      expect(start).toBeGreaterThanOrEqual(0);
      const expectedPage = pages[page - 1]!;
      const prefix = pages.slice(0, page - 1).reduce((sum, p) => sum + p.text.length + PAGE_SEPARATOR.length, 0);
      const pageOffset = expectedPage.text.indexOf(value);
      expect(aligned.locateOffset(start)).toEqual({
        page, page_label: expectedPage.page_label, paragraph,
        char_start: prefix + pageOffset, page_char_start: pageOffset,
      });
    }
  });

  it('aligns unique paragraphs in partial cloud text without guessing other offsets', () => {
    const { pages } = extracted.get(name)!;
    const cloud = 'Cloud preface\nOffset correction reduced drift in the empty chamber by twelve percent.\nCloud appendix';
    const { locateOffset } = alignCloudFulltext(cloud, pages);
    expect(locateOffset(cloud.indexOf('correction'))).toMatchObject({ page: 2, page_label: '1188', paragraph: 2 });
    expect(locateOffset(0)).toBeUndefined();
    expect(locateOffset(cloud.indexOf('appendix'))).toBeUndefined();
    expect(alignCloudFulltext(`${cloud}\n${cloud}`, pages).locateOffset(cloud.indexOf('correction'))).toBeUndefined();
  });
});

describe('PDF page cache', () => {
  it('reads through by attachment and hash and rebuilds malformed entries', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ai4s-review-cache-'));
    try {
      const bytes = await readFile(fixture('zh-cid.pdf'));
      const hash = createHash('sha256').update(bytes).digest('hex');
      const key = 'XYZW4567';
      const output = join(dir, 'pages', `${key}.${hash}.json`);
      const first = await getCachedPdfPages(dir, key, bytes);
      expect(first).toEqual({ ...extracted.get('zh-cid.pdf'), schema_version: '1.0', attachment_key: key });
      expect(JSON.parse(await readFile(output, 'utf8'))).toEqual(first);

      await utimes(output, 1000, 1000);
      expect(await getCachedPdfPages(dir, key, bytes)).toEqual(first);
      expect((await stat(output)).mtimeMs).toBe(1000 * 1000);

      await writeFile(output, '{broken json');
      const rebuilt = await Promise.all([getCachedPdfPages(dir, key, bytes), getCachedPdfPages(dir, key, bytes)]);
      expect(rebuilt).toEqual([first, first]);
      expect(JSON.parse(await readFile(output, 'utf8'))).toEqual(first);

      const replacement = await getCachedPdfPages(dir, key, await readFile(fixture('en-single-column.pdf')));
      expect(replacement.content_sha256).not.toBe(hash);
      expect((await readdir(join(dir, 'pages'))).sort())
        .toEqual([`${key}.${hash}.json`, `${key}.${replacement.content_sha256}.json`].sort());
      await expect(getCachedPdfPages(dir, '../escape', bytes)).rejects.toThrow();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
