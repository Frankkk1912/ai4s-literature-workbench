import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildReviewCorpus, loadReviewCorpus } from '../../../src/features/review/corpus.js';
import {
  addReviewEvidence, listReviewEvidence, removeReviewEvidence, updateReviewEvidence,
} from '../../../src/features/review/evidence-store.js';
import { reviewDirectory, textHash, withReviewWrite } from '../../../src/features/review/project.js';
import { article, fixture, gold, itemsScope, pdf, reviewMock } from './helpers.js';

let dataDir: string;
beforeEach(async () => { dataDir = await mkdtemp(join(tmpdir(), 'ai4s-review-evidence-')); });
afterEach(async () => { await rm(dataDir, { recursive: true, force: true }); });

const en = gold['en-single-column.pdf'].quotes;
const zh = gold['zh-cid.pdf'].quotes;
const draft = (item_key: string, quote: string, claim = 'Fixture claim') => ({
  item_key, quote, claim, claim_type: 'finding' as const,
});
const abstract = 'The fixture abstract describes three recorded observations.';
const cloud = 'A first unpaginated paragraph mentions heat.\n\nA cloud passage includes a repeatable calibration measurement.';

async function builtCorpus() {
  const mock = reviewMock(dataDir);
  for (const item of [
    article('ENITEM01'), article('ZHITEM01'), article('ABSTRACT', { abstractNote: abstract }), article('CLOUD001'), article('NODATA01'),
  ]) mock.items.set(item.key, item);
  const directory = await mock.init(itemsScope([...mock.items.keys()]));
  mock.children.set('ENITEM01', [pdf('ENFILE01')]);
  mock.children.set('ZHITEM01', [pdf('ZHFILE01')]);
  mock.children.set('CLOUD001', [pdf('CLDFILE1')]);
  mock.pdfFiles.set('ENFILE01', await readFile(fixture('en-single-column.pdf')));
  mock.pdfFiles.set('ZHFILE01', await readFile(fixture('zh-cid.pdf')));
  mock.cloudText.set('CLDFILE1', { content: cloud, totalPages: 20, indexedPages: 2 });
  await buildReviewCorpus(directory, mock.ctx);
  return { directory, mock };
}

describe('review evidence', () => {
  it('verifies gold PDF quotes, including a Chinese line break and full-document offsets', async () => {
    const { directory } = await builtCorpus();
    const english = en[4]!;
    const chinese = zh[1]!;
    const result = await addReviewEvidence(directory, [draft('ENITEM01', english.quote), draft('ZHITEM01', chinese.quote)]);
    expect(result.results).toMatchObject([
      { status: 'accepted', card_id: 'EC-ENITEM01-0001', page: english.page, page_label: english.page_label, paragraph: english.paragraph, page_source: 'exact' },
      { status: 'accepted', card_id: 'EC-ZHITEM01-0001', page: chinese.page, page_label: chinese.page_label, paragraph: chinese.paragraph, page_source: 'exact' },
    ]);
    const { cards } = await listReviewEvidence(directory);
    const entries = (await loadReviewCorpus(directory)).entries;
    const enEntry = entries.find(({ item_key }) => item_key === 'ENITEM01')!;
    const zhEntry = entries.find(({ item_key }) => item_key === 'ZHITEM01')!;
    const enCache = JSON.parse(await readFile(join(directory, 'pages', `ENFILE01.${enEntry.content_sha256}.json`), 'utf8'));
    const zhCache = JSON.parse(await readFile(join(directory, 'pages', `ZHFILE01.${zhEntry.content_sha256}.json`), 'utf8'));
    expect(enCache.pages.map((p: { text: string }) => p.text).join('\n\n').slice(cards[0]!.char_start, cards[0]!.char_end)).toBe(english.quote);
    expect(zhCache.pages[0].text.slice(cards[1]!.char_start, cards[1]!.char_end)).toContain('先校对填\n写时间');
    expect(cards[1]).toMatchObject({
      quote: chinese.quote, lang: 'zh', quote_norm_sha256: expect.stringMatching(/^[a-f0-9]{64}$/),
      content_sha256: zhEntry.content_sha256, created_by: 'agent',
    });
  });

  it('persists verified abstract and cloud evidence with honest page mapping', async () => {
    const { directory } = await builtCorpus();
    const cloudQuote = cloud.split('\n\n')[1]!;
    const result = await addReviewEvidence(directory, [
      draft('ABSTRACT', abstract),
      draft('CLOUD001', cloudQuote),
      draft('ZHITEM01', '本研究采用纸质模型记录'),
    ]);
    expect(result.results).toMatchObject([
      { status: 'accepted', page_source: 'none', page: null, page_label: null, paragraph: 1 },
      { status: 'accepted', page_source: 'approximate', page: 1, page_label: null, paragraph: 2 },
      { status: 'accepted', page_source: 'exact', page: 1 },
    ]);
    const { cards } = await listReviewEvidence(directory);
    expect(cards[0]).toMatchObject({ support_tier: 'abstract', attachment_key: null, content_sha256: textHash(abstract) });
    expect(cards[1]).toMatchObject({ support_tier: 'full_text', attachment_key: 'CLDFILE1', char_start: cloud.indexOf(cloudQuote), char_end: cloud.length });
  });

  it('rejects fabricated, changed-digit, too short, mismatched, missing and textless entries', async () => {
    const { directory } = await builtCorpus();
    const result = await addReviewEvidence(directory, [
      draft('ENITEM01', 'Unsubstantiated silicate zebras danced underneath Borneo.'),
      draft('ENITEM01', en[2]!.quote.replace('3-7', '3-8')),
      draft('ENITEM01', 'The chamber'),
      draft('UNKNOWN1', en[0]!.quote),
      draft('NODATA01', en[0]!.quote),
      { ...draft('ENITEM01', en[0]!.quote), attachment_key: 'WRONGPDF' },
    ]);
    expect(result.results.map((row) => 'reason' in row && row.reason)).toEqual([
      'quote_not_found', 'quote_not_found', 'quote_too_short', 'item_not_in_corpus', 'item_has_no_text',
      'attachment_does_not_match_corpus_source',
    ]);
    expect(result.results[0]).toMatchObject({ candidates: [
      { page: expect.any(Number), page_label: expect.any(String), paragraph: expect.any(Number), snippet: expect.any(String) },
      expect.any(Object), expect.any(Object),
    ] });
    expect(result.results[1]).toMatchObject({ candidates: [
      { page: 1, page_label: '1187', paragraph: 2, snippet: expect.stringContaining('3–7 minute') },
      expect.any(Object), expect.any(Object),
    ] });
    await expect(readFile(join(directory, 'evidence.jsonl'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('takes the first repeated match, keeps stable IDs on reload, and allows a different claim', async () => {
    const { directory } = await builtCorpus();
    const text = 'The same full sentence appears in both test pages.';
    const hash = 'b'.repeat(64);
    const page = { page: 1, page_label: 'i', text, paragraphs: [{ index: 1, char_start: 0, char_end: text.length }] };
    const corpus = await loadReviewCorpus(directory);
    const entry = corpus.entries.find(({ item_key }) => item_key === 'ENITEM01')!;
    Object.assign(entry, { content_sha256: hash, pages: 2, page_labels: ['i', 'ii'] });
    await mkdir(join(directory, 'pages'), { recursive: true });
    await writeFile(join(directory, 'pages', `ENFILE01.${hash}.json`), JSON.stringify({
      schema_version: '1.0', attachment_key: 'ENFILE01', content_sha256: hash, text_status: 'full_text',
      page_labels: ['i', 'ii'], pages: [page, { ...page, page: 2, page_label: 'ii' }],
    }));
    await writeFile(join(directory, 'corpus.json'), JSON.stringify(corpus));
    const firstDraft = draft('ENITEM01', text);
    expect((await addReviewEvidence(directory, [firstDraft])).results).toMatchObject([
      { status: 'accepted', card_id: 'EC-ENITEM01-0001', page_label: 'i', ambiguous_location: true },
    ]);
    const reloaded = reviewDirectory(dataDir, { type: 'user', id: 123 }, 'test-review');
    expect((await addReviewEvidence(reloaded, [
      { ...firstDraft, quote: text.replace('same full', 'same\nfull') },
      draft('ENITEM01', text, 'A distinct claim'),
    ])).results).toMatchObject([
      { status: 'duplicate', card_id: 'EC-ENITEM01-0001' },
      { status: 'accepted', card_id: 'EC-ENITEM01-0002' },
    ]);
    expect((await listReviewEvidence(reloaded)).cards[0]).toMatchObject({ ambiguous_location: true, char_start: 0 });
  });

  it('preserves and reports corrupt lines and exports filtered data in both formats', async () => {
    const { directory } = await builtCorpus();
    const path = join(directory, 'evidence.jsonl');
    await addReviewEvidence(directory, [draft('ENITEM01', en[0]!.quote, 'Fixture | "result"')]);
    await appendFile(path, '{"card_id":"EC-ENITEM01-0004"\n');
    const write = await addReviewEvidence(directory, [
      { ...draft('ENITEM01', en[1]!.quote, 'Measurement'), claim_type: 'method' },
      draft('ABSTRACT', abstract, 'Abstract result'),
      draft('ABSTRACT', 'Too short'),
    ]);
    expect(write).toMatchObject({ corrupt_lines: [2], corrupt_line_count: 1, results: [
      { status: 'accepted', card_id: 'EC-ENITEM01-0005' },
      { status: 'accepted', card_id: 'EC-ABSTRACT-0001' },
      { status: 'rejected', reason: 'quote_too_short' },
    ] });
    expect(await readFile(path, 'utf8')).toContain('{"card_id":"EC-ENITEM01-0004"\n');
    const markdown = await listReviewEvidence(directory, {
      item_keys: ['ENITEM01'], claim_type: 'finding', support_tier: 'full_text', query: 'RESULT', format: 'markdown',
    });
    expect(markdown).toMatchObject({ total: 1, corrupt_lines: [2], format: 'markdown', table: expect.stringContaining('Fixture \\| "result"') });
    const csv = await listReviewEvidence(directory, { query: 'result', format: 'csv', limit: 1 });
    expect(csv).toMatchObject({ total: 2, format: 'csv', table: expect.stringContaining('"Fixture | ""result"""') });
    expect((await listReviewEvidence(directory, { support_tier: 'abstract' })).cards.map(({ card_id }) => card_id)).toEqual(['EC-ABSTRACT-0001']);
  });

  it('rejects overlapping writers and releases the project lock for retry', async () => {
    const { directory } = await builtCorpus();
    const drafts = [draft('ENITEM01', en[0]!.quote)];
    await withReviewWrite(directory, async () => {
      await expect(addReviewEvidence(directory, drafts)).rejects.toThrow('holds the project lock');
    });
    expect((await addReviewEvidence(directory, drafts)).results).toMatchObject([{ card_id: 'EC-ENITEM01-0001' }]);
  });

  it('updates claim metadata without rewriting quote hashes and soft-deletes with a tombstone (#44)', async () => {
    const { directory } = await builtCorpus();
    const quote = en[0]!.quote;
    expect((await addReviewEvidence(directory, [draft('ENITEM01', quote, 'Typo claim')])).results)
      .toMatchObject([{ status: 'accepted', card_id: 'EC-ENITEM01-0001' }]);
    const before = (await listReviewEvidence(directory)).cards[0]!;
    const updated = await updateReviewEvidence(directory, [{
      card_id: 'EC-ENITEM01-0001', claim: 'Corrected claim', claim_type: 'mechanism', section: 'Results',
    }]);
    expect(updated.results).toMatchObject([{
      status: 'updated', card_id: 'EC-ENITEM01-0001', quote_unchanged: true,
      quote_norm_sha256: before.quote_norm_sha256,
    }]);
    const listed = await listReviewEvidence(directory);
    expect(listed.cards[0]).toMatchObject({
      claim: 'Corrected claim', claim_type: 'mechanism', section: 'Results',
      quote: before.quote, quote_norm_sha256: before.quote_norm_sha256,
      updated_at: expect.any(String),
    });
    expect(listed.cards[0]).not.toHaveProperty('deleted_at');

    const removed = await removeReviewEvidence(directory, ['EC-ENITEM01-0001']);
    expect(removed.results).toMatchObject([{ status: 'deleted', tombstone: true, deleted_at: expect.any(String) }]);
    expect((await listReviewEvidence(directory)).cards).toEqual([]);
    expect((await listReviewEvidence(directory)).deleted_count).toBe(1);
    const tombstones = await listReviewEvidence(directory, { include_deleted: true });
    expect(tombstones.cards).toHaveLength(1);
    expect(tombstones.cards[0]).toMatchObject({
      card_id: 'EC-ENITEM01-0001', deleted_at: expect.any(String),
      quote: before.quote, quote_norm_sha256: before.quote_norm_sha256, claim: 'Corrected claim',
    });
    expect(await readFile(join(directory, 'evidence.jsonl'), 'utf8')).toContain('"deleted_at"');

    expect((await updateReviewEvidence(directory, [{ card_id: 'EC-ENITEM01-0001', claim: 'Nope' }])).results)
      .toMatchObject([{ status: 'rejected', reason: 'card_deleted' }]);
  });
});
