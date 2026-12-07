import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { RateLimitedFetcher } from '../../src/api/http.js';
import { LocalWebClient } from '../../src/api/local-writer.js';
import { WebApiClient } from '../../src/api/web-client.js';
import { parseReadingNote } from '../../src/features/close-reading/note-html.js';
import type { Reading } from '../../src/features/close-reading/schemas.js';
import { buildReviewCorpus } from '../../src/features/review/corpus.js';
import { readEvidence } from '../../src/features/review/evidence-store.js';
import { closeReadingTools } from '../../src/tools/close-reading.js';
import reviewPassages from '../../src/tools/review-passages.js';
import { article, fixture, gold, itemsScope, pdf, reviewMock } from '../features/review/helpers.js';

const item_key = 'PARENT1';
const attachment_key = 'PDFMAIN';
const supplement = 'PDFOTHER';
const quote = gold['en-single-column.pdf'].quotes[0]!.quote;
const methodQuote = gold['en-single-column.pdf'].quotes[1]!.quote;
const supplementQuote = gold['en-two-column.pdf'].quotes[0]!.quote;
const abstract = 'The abstract reports a repeatable silver plateau during the fixture experiment.';
const previewTool = 'zotero_apply_close_reading_notes';
const slug = 'test-review';
let dataDir: string;

beforeEach(async () => { dataDir = await mkdtemp(join(tmpdir(), 'ai4s-close-reading-')); });
afterEach(async () => { await rm(dataDir, { recursive: true, force: true }); });

function annotation(key: string, type: string, text?: string, data: Record<string, unknown> = {}) {
  return { key, version: 3, data: {
    itemType: 'annotation', parentItem: attachment_key, annotationType: type, annotationText: text,
    annotationColor: '#ffd400', annotationSortIndex: '00000|000001|00002', annotationIsExternal: false,
    tags: [{ tag: 'fixture tag' }], annotationPosition: '{"pageIndex":0}', ...data,
  } };
}

async function fixtureReading(options: { scanned?: boolean; abstract?: string; noPdf?: boolean } = {}) {
  const mock = reviewMock(dataDir);
  mock.items.set(item_key, article(item_key, { abstractNote: options.abstract }));
  mock.children.set(item_key, options.noPdf ? [] : [pdf(attachment_key, {}, 9000), pdf(supplement, {}, 1000)]);
  if (!options.noPdf) {
    mock.pdfFiles.set(attachment_key, await readFile(fixture(options.scanned ? 'scanned-image-only.pdf' : 'en-single-column.pdf')));
    if (!options.scanned) mock.pdfFiles.set(supplement, await readFile(fixture('en-two-column.pdf')));
  }
  const call = async (name: string, args: Record<string, unknown> = {}, ctx = mock.ctx): Promise<any> => {
    const tool = closeReadingTools.find((candidate) => candidate.name === name)!;
    return (await tool.handler({ item_key, ...args }, ctx)).structuredContent;
  };
  const prepare = () => call('close_reading_prepare');
  const submit = async (revision: number, args: Record<string, unknown> = {}): Promise<Reading> =>
    (await call('close_reading_submit', { revision, ...args })).reading;
  const makeExcerpt = async (excerpt = quote, extra: Record<string, unknown> = { attachment_key }) => {
    const { revision } = await prepare();
    return submit(revision, { units: [{ kind: 'ai_excerpt', ref: 'paper', quote: excerpt, ...extra }] });
  };
  const apply = (confirm_plan_hash: string) => call(previewTool, { dry_run: false, confirm_plan_hash });
  const initReview = async (itemKeys = [item_key]) => {
    const directory = await mock.init(itemsScope(itemKeys));
    await buildReviewCorpus(directory, mock.ctx);
    return directory;
  };
  const browse = async (args: Record<string, unknown> = {}, ctx = mock.ctx): Promise<any> => {
    const input = z.object(reviewPassages.inputSchema).parse({ slug, source: 'close_reading', ...args });
    return (await reviewPassages.handler(input, ctx)).structuredContent;
  };
  return { ...mock, call, prepare, submit, makeExcerpt, apply, initReview, browse };
}

type Mock = Awaited<ReturnType<typeof fixtureReading>>;
type NoteRow = ReturnType<typeof note>;

function note(key: string, html: string, version = 2) {
  return { key, version, data: { itemType: 'note', parentItem: item_key, note: html, deleted: false } };
}

function notesFixture(mock: Mock) {
  const notes = new Map<string, NoteRow>([
    ['HUMANNTE', note('HUMANNTE', '<p>Private comments.</p>')],
    ['EVDNCNTE', note('EVDNCNTE', '<p>[AI4S-Evidence-Note:v1:test-review:PARENT1]</p>')],
  ]);
  const originalChildren = mock.router.getItemChildren.getMockImplementation()!;
  mock.router.getItemChildren.mockImplementation(async (key, query) => {
    const result = await originalChildren(key, query);
    if (key !== item_key || (query as { itemType?: string }).itemType !== 'note') return result;
    return { ...result, data: [...notes.values()], totalResults: notes.size };
  });

  let version = 20;
  let loseCreateResponse = false;
  const writes: string[] = [];
  const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
    const uri = new URL(url);
    expect(uri.origin).toBe('https://zotero.fixture.test');
    const match = /^\/users\/123\/items(?:\/([A-Z0-9]+))?(\/(?:children|file))?$/u.exec(uri.pathname);
    if (!match) throw new Error(`Unexpected fixture URL ${uri.pathname}`);
    const [, key, suffix] = match;
    const method = init?.method ?? 'GET';
    const headers = { 'last-modified-version': String(version) };
    if (method === 'GET' && suffix === '/children') {
      return Response.json([...notes.values()], { headers: { ...headers, 'Total-Results': String(notes.size) } });
    }
    if (method === 'GET' && suffix === '/file') {
      const bytes = mock.pdfFiles.get(key!);
      return bytes ? new Response(Buffer.from(bytes), { headers }) : new Response(null, { status: 404 });
    }
    if (method === 'GET' && key) {
      const item = mock.items.get(key) ?? notes.get(key);
      return item ? Response.json(item, { headers }) : new Response(null, { status: 404 });
    }
    if (method === 'POST' && !key) {
      const [created] = JSON.parse(String(init?.body));
      expect(created.version).toBe(0);
      expect(created.key).toMatch(/^[2-9A-HJ-NP-Z]{8}$/u);
      writes.push(`POST ${created.key}`);
      notes.set(created.key, note(created.key, `<div data-schema-version="9">\n${created.note}\n</div>`, ++version));
      if (loseCreateResponse) {
        loseCreateResponse = false;
        throw new Error('Fixture lost response after creation');
      }
      return Response.json({ successful: { 0: { key: created.key, version } } }, { headers });
    }
    if (method === 'PATCH' && key) {
      const row = notes.get(key)!;
      writes.push(`PATCH ${key}`);
      if (Number(new Headers(init?.headers).get('If-Unmodified-Since-Version')) !== row.version) {
        return new Response('Stale version', { status: 412, headers });
      }
      const patch = JSON.parse(String(init?.body));
      expect(Object.keys(patch)).toEqual(['note']);
      row.version = ++version;
      row.data.note = patch.note;
      return new Response(null, { status: 204, headers });
    }
    throw new Error(`Unexpected fixture request ${method} ${uri.pathname}`);
  });
  mock.ctx.web = new WebApiClient({ apiKey: 'MOCK', baseUrl: 'https://zotero.fixture.test', fetcher: new RateLimitedFetcher({ fetchImpl }) });
  return { notes, writes, loseResponse: () => { loseCreateResponse = true; } };
}

describe('close-reading annotations and prepared revisions', () => {
  it('classifies all annotations without a review project, splitting selections and comments', async () => {
    const mock = await fixtureReading();
    mock.children.set(attachment_key, [
      annotation('HIGHLITE', 'highlight', quote, { annotationComment: quote }),
      annotation('NOTE2020', 'note', quote, { annotationComment: 'User note' }),
      annotation('IMAGE123', 'image', quote, { annotationComment: 'Image caption' }),
      annotation('TEXT1234', 'text', quote),
      annotation('INK12345', 'ink'), annotation('OTHER123', 'future-kind', quote),
      annotation('DELETED1', 'highlight', quote, { deleted: true }),
      annotation('WRONG123', 'highlight', quote, { parentItem: supplement }),
    ]);
    mock.children.set(supplement, [
      annotation('UNDERLIN', 'underline', supplementQuote, { parentItem: supplement, annotationIsExternal: true }),
    ]);
    const result = await mock.call('close_reading_annotations', { item_keys: [item_key] });
    expect(result.captures).toMatchObject([
      { attachment_key, count: 6, read_source: 'cloud', complete: true },
      { attachment_key: supplement, count: 1, complete: true },
    ]);
    expect(result.notice).toMatch(/unsynced/u);
    expect(result.annotations.find((row: any) => row.annotation_key === 'HIGHLITE')).toMatchObject({
      color: '#ffd400', tags: ['fixture tag'], is_external: false, sort_index: '00000|000001|00002', version: 3,
      units: [{ kind: 'user_highlight', quote }, { kind: 'user_comment', comment: quote }],
    });
    const units = result.annotations.flatMap((row: any) => row.units);
    expect(units.filter((unit: any) => unit.quote).map(({ kind }: any) => kind)).toEqual(['user_highlight', 'user_underline']);
    expect(units.map(({ kind }: any) => kind)).toEqual(expect.arrayContaining(['user_note', 'user_image', 'user_text', 'user_ink', 'user_other']));
    expect(result.annotations.at(-1)).toMatchObject({ is_external: true, attachment_key: supplement });
    const { revision } = await mock.prepare();
    const reading = await mock.submit(revision);
    expect(reading.units.find(({ kind }) => kind === 'user_underline')).toMatchObject({
      quote_status: 'verified', attachment_key: supplement, page: 1, page_label: 'S4',
    });
  });

  it('retains old annotations across interrupted and degraded reads, and removes only after a complete same-source read', async () => {
    const mock = await fixtureReading();
    const original = mock.router.getItemChildren.getMockImplementation()!;
    let source: 'local' | 'cloud' = 'local';
    let interrupt = false;
    mock.router.getItemChildren.mockImplementation(async (key, page) => {
      if (key === attachment_key && interrupt && page.start) throw new Error('Fixture pagination interrupted');
      return { ...(await original(key, page)), source };
    });
    mock.children.set(attachment_key, [annotation('HIGHLITE', 'highlight', quote)]);
    const first = await mock.submit((await mock.prepare()).revision);
    const id = first.units[0]!.unit_id;
    interrupt = true;
    mock.children.set(attachment_key, Array.from({ length: 101 }, (_, index) => annotation(`NOTE${index}`, 'note')));
    const partial = await mock.submit((await mock.prepare()).revision);
    expect(partial.annotations_snapshot.attachments[0]).toMatchObject({ complete: false, count: 100, error: 'annotation_read_failed_or_incomplete' });
    expect(partial.units.find(({ unit_id }) => unit_id === id)).toMatchObject({ annotation_state: 'stale' });
    interrupt = false;
    source = 'cloud';
    mock.children.set(attachment_key, []);
    for (let i = 0; i < 2; i++) {
      const degraded = await mock.submit((await mock.prepare()).revision);
      expect(degraded.annotations_snapshot.attachments[0]).toMatchObject({ complete: false, count: 0, error: 'annotation_source_degraded_to_cloud' });
      expect(degraded.units.find(({ unit_id }) => unit_id === id)).toMatchObject({ annotation_state: 'stale' });
    }
    source = 'local';
    const complete = await mock.submit((await mock.prepare()).revision);
    expect(complete.annotations_snapshot.attachments[0]).toMatchObject({ complete: true, count: 0 });
    expect(complete.units.find(({ unit_id }) => unit_id === id)).toMatchObject({ annotation_state: 'removed', quote_status: 'unverified' });
  });

  it('uses a private page cache, checks concurrent revisions and records uncertain PDF locations', async () => {
    const mock = await fixtureReading();
    const review = await mock.initReview();
    mock.children.set(attachment_key, [
      annotation('AMBGUOUS', 'highlight', 'tile', { annotationPosition: '{"pageIndex":1}' }),
      annotation('LOCALPAG', 'underline', 'chamber', { annotationPosition: '{"pageIndex":1}' }),
      annotation('MISMATCH', 'highlight', quote, { annotationPosition: '{"pageIndex":2}', annotationPageLabel: '1189' }),
      annotation('CROSSING', 'highlight', quote, { annotationPosition: '{"pageIndex":0,"nextPageRects":[[1,2,3,4]]}' }),
      annotation('ATBORDER', 'highlight', 'thermal pulses. The control tiles were held'),
      annotation('NOTFOUND', 'highlight', 'A missing selection from this fixture.'),
    ]);
    const { revision } = await mock.prepare();
    await rm(review, { recursive: true });
    const text = await mock.call('close_reading_text', { revision, attachment_key, page: 1, limit: 1 });
    expect(text.paragraphs[0]).toMatchObject({ page: 1, page_label: '1187' });
    expect(text.paragraphs[0].text).toContain(quote);
    const input = {
      sections: { results: ['first', 'summary'] },
      units: [
        { kind: 'ai_excerpt', ref: 'first', quote, attachment_key },
        { kind: 'ai_synthesis', ref: 'summary', claim: 'A plateau was reported.', supports: ['first'] },
      ],
    };
    const attempts = await Promise.allSettled([mock.submit(revision, input), mock.submit(revision, input)]);
    expect(attempts.filter(({ status }) => status === 'fulfilled')).toHaveLength(1);
    await expect(mock.submit(revision, input)).rejects.toThrow(/Prepare a new revision and resubmit all units/i);
    const { reading } = await mock.call('close_reading_get') as { reading: Reading };
    const get = (key: string) => reading.units.find(({ annotation_key }) => annotation_key === key);
    expect(get('AMBGUOUS')).toMatchObject({ quote_status: 'ambiguous', ambiguous_location: true, page_source: 'annotation' });
    expect(get('AMBGUOUS')?.page).toBeUndefined();
    expect(get('LOCALPAG')).toMatchObject({ quote_status: 'verified', page: 2, char_start: expect.any(Number) });
    expect(get('MISMATCH')).toMatchObject({ quote_status: 'verified', annotation_page: 3, page: 1 });
    for (const key of ['CROSSING', 'ATBORDER']) {
      expect(get(key)).toMatchObject({ quote_status: 'cross_page_unsupported', page_source: 'annotation' });
      expect(get(key)?.page).toBeUndefined();
    }
    expect(get('NOTFOUND')).toMatchObject({ quote_status: 'not_found', quote: 'A missing selection from this fixture.', candidates: expect.any(Array) });
    expect(get('NOTFOUND')?.candidates).toHaveLength(3);
    expect(reading.sections.results).toHaveLength(2);
    expect(reading.units.find(({ kind }) => kind === 'ai_synthesis')).toMatchObject({ support_status: 'located' });
  });

  it('replace mode and re-prepare drop prior AI units instead of appending orphans (#11)', async () => {
    const mock = await fixtureReading();
    const first = await mock.submit((await mock.prepare()).revision, {
      units: [
        { kind: 'ai_excerpt', ref: 'one', quote, attachment_key },
        { kind: 'ai_excerpt', ref: 'two', quote: methodQuote, attachment_key },
      ],
    });
    expect(first.units.filter((unit) => unit.source === 'ai_close_reading')).toHaveLength(2);
    await expect(mock.submit(first.revision, { units: [{ kind: 'ai_excerpt', ref: 'again', quote, attachment_key }] }))
      .rejects.toThrow(/resubmit all units/i);
    const prepared = await mock.prepare();
    const afterPrepare = (await mock.call('close_reading_get')).reading as Reading;
    expect(afterPrepare.units.filter((unit) => unit.source === 'ai_close_reading')).toHaveLength(0);
    const replaced = await mock.submit(prepared.revision, {
      mode: 'replace',
      units: [{ kind: 'ai_excerpt', ref: 'fresh', quote, attachment_key }],
    });
    expect(replaced.units.filter((unit) => unit.source === 'ai_close_reading')).toHaveLength(1);
    expect(replaced.units.find((unit) => unit.source === 'ai_close_reading')).toMatchObject({ quote });
  });

  it('distinguishes unreadable PDFs, oversized files and parser failures', async () => {
    const mock = await fixtureReading();
    mock.children.set(item_key, [pdf('BADPDF01'), pdf('LARGEPDF', {}, 100_000_000), pdf('MISSING1')]);
    mock.pdfFiles.set('BADPDF01', Buffer.from('This fixture is not a PDF.'));
    const prepared = await mock.prepare();
    expect(prepared.text_status).toBe('no_text');
    expect(prepared.attachments).toEqual(expect.arrayContaining([
      expect.objectContaining({ attachment_key: 'BADPDF01', status: 'extraction_failed' }),
      expect.objectContaining({ attachment_key: 'LARGEPDF', status: 'too_large' }),
      expect.objectContaining({ attachment_key: 'MISSING1', status: 'unreadable' }),
    ]));
    expect(mock.web.downloadFileBytes).not.toHaveBeenCalledWith(expect.anything(), 'LARGEPDF', expect.anything());
  });

  it('verifies abstract excerpts without pages and permits comments when there is no text', async () => {
    const mock = await fixtureReading({ scanned: true, abstract });
    mock.children.set(attachment_key, [annotation('HIGHLITE', 'highlight', abstract, { annotationComment: 'This is a comment.' })]);
    const { revision } = await mock.prepare();
    const text = await mock.call('close_reading_text', { revision });
    expect(text).toMatchObject({ text_status: 'abstract_only', text_notice: '仅有摘要', paragraphs: [{ text: abstract }] });
    expect(text.paragraphs[0].page).toBeUndefined();
    const reading = await mock.submit(revision, {
      units: [
        { kind: 'ai_excerpt', ref: 'abstract', quote: abstract },
        { kind: 'ai_synthesis', ref: 'summary', claim: 'Summarized.', supports: ['abstract'] },
        { kind: 'ai_excerpt', ref: 'missing', quote },
      ],
    });
    expect(reading).toMatchObject({ text_status: 'abstract_only', text_notice: '仅有摘要' });
    expect(reading.units.find((unit) => unit.kind === 'ai_excerpt' && unit.quote === abstract)).toMatchObject({
      quote_status: 'verified', text_source: 'abstract', attachment_key: null, page_source: 'none', char_start: 0,
    });
    expect(reading.units.find((unit) => unit.kind === 'ai_excerpt' && unit.quote === quote)).toMatchObject({ quote_status: 'not_found' });
    expect(reading.units.find(({ kind }) => kind === 'user_highlight')).toMatchObject({ quote_status: 'unverified', page_source: 'none' });

    mock.items.set(item_key, article(item_key));
    mock.children.set(attachment_key, []);
    expect((await mock.prepare()).text_status).toBe('no_text');
    mock.children.set(attachment_key, [annotation('NOTE1234', 'note', undefined, { annotationComment: 'Plain note' })]);
    const noText = await mock.prepare();
    expect(noText.text_status).toBe('annotations_only');
    await expect(mock.submit(noText.revision, { units: [{ kind: 'ai_excerpt', ref: 'absent', quote }] })).rejects.toThrow(/No PDF text or abstract/u);
    await expect(mock.submit(noText.revision, {
      units: [{ kind: 'ai_synthesis', ref: 'summary', claim: 'Unsupported', supports: ['missing'] }],
    })).rejects.toThrow(/No PDF text or abstract/u);
    expect((await mock.submit(noText.revision)).units).toEqual(expect.arrayContaining([expect.objectContaining({
      kind: 'user_note', comment: 'Plain note', quote_status: 'not_applicable',
    })]));
  });
});

describe('close-reading note sync and import', () => {
  it('previews one readable, parseable note and requires a hash; preserves unrelated notes and conflicts on drift', async () => {
    const mock = await fixtureReading({ noPdf: true, abstract });
    const { notes, writes } = notesFixture(mock);
    const reading = await mock.makeExcerpt(abstract, { claim: 'Fewer than <5 & unchanged.' });
    const preview = await mock.call(previewTool);
    expect(preview).toMatchObject({ dry_run: true, status: 'preview', action: { decision: 'create' }, revision: reading.revision });
    expect(writes).toHaveLength(0);
    await expect(mock.call(previewTool, { confirm_plan_hash: preview.plan_hash })).rejects.toThrow(/dry_run is still true/u);
    await expect(mock.call(previewTool, { dry_run: false })).rejects.toThrow(/confirm_plan_hash/u);
    expect(preview.action.note_html).toContain('仅有摘要');
    expect(preview.action.note_html).toContain('&lt;5 &amp; unchanged');
    expect(parseReadingNote(preview.action.note_html, item_key)).toMatchObject({
      text_status: 'abstract_only', revision: reading.revision, locators: [{
        unit_id: reading.units[0]!.unit_id, kind: 'ai_excerpt', quote: abstract, text_source: 'abstract',
        attachment_key: null, content_sha256: reading.units[0]!.content_sha256, char_start: 0, char_end: abstract.length,
      }],
    });
    const created = await mock.apply(preview.plan_hash);
    expect(created.status).toBe('created');
    expect(JSON.parse(await readFile(created.receipt_path, 'utf8'))).toMatchObject({ status: 'created', note_key: created.note_key });
    expect(await mock.apply(preview.plan_hash)).toMatchObject({ status: 'unchanged' });
    expect((await mock.call(previewTool)).action.decision).toBe('unchanged');
    expect(notes.get('EVDNCNTE')?.data.note).toContain('AI4S-Evidence-Note');
    expect(notes.get('HUMANNTE')?.data.note).toBe('<p>Private comments.</p>');
    expect(notes.size).toBe(3);
    await mock.submit((await mock.prepare()).revision, { question: 'How was the plateau measured?' });
    const automaticUpdate = await mock.call(previewTool);
    expect(automaticUpdate.action.decision).toBe('update');
    expect(await mock.apply(automaticUpdate.plan_hash)).toMatchObject({ status: 'updated', note_key: created.note_key });
    const managed = notes.get(created.note_key)!;
    managed.data.note += '<p>My own edit.</p>';
    managed.version++;
    const drift = await mock.call(previewTool);
    expect(drift.action).toMatchObject({ decision: 'conflict', reason: expect.stringMatching(/baseline/u) });
    expect(drift.action.note_html).toBeUndefined();
    expect(await mock.apply(drift.plan_hash)).toMatchObject({ status: 'conflict' });
    expect(writes).toEqual([`POST ${created.note_key}`, `PATCH ${created.note_key}`]);
    const takeover = await mock.call(previewTool, { takeover: true });
    expect(takeover.action.decision).toBe('update');
    expect(await mock.apply(takeover.plan_hash)).toMatchObject({ status: 'updated', note_key: created.note_key });
    expect(notes.size).toBe(3);
    expect(writes).toEqual([`POST ${created.note_key}`, `PATCH ${created.note_key}`, `PATCH ${created.note_key}`]);
  });

  it('re-verifies a short abstract and escaped quote text when importing on a second machine', async () => {
    const quote = 'A & <B> ';
    const mock = await fixtureReading({ noPdf: true, abstract: quote });
    notesFixture(mock);
    const reading = await mock.makeExcerpt(quote, {});
    expect(reading.units[0]).toMatchObject({ quote_status: 'verified', page_source: 'none' });
    const preview = await mock.call(previewTool);
    expect(await mock.apply(preview.plan_hash)).toMatchObject({ status: 'created' });
    const secondCtx = { ...mock.ctx, config: { ...mock.ctx.config, dataDir: join(dataDir, 'second-abstract') } };
    const imported = await mock.call('close_reading_import_notes', {}, secondCtx);
    expect(imported.reading.units[0]).toMatchObject({ quote, quote_status: 'verified', page_source: 'none' });
    expect(imported.reading.units[0].page).toBeUndefined();
    mock.items.set(item_key, article(item_key, { abstractNote: 'A different abstract.' }));
    const mismatch = await mock.call('close_reading_import_notes', {}, secondCtx);
    expect(mismatch.results).toMatchObject([{ status: 'rejected', reason: 'text_hash_mismatch' }]);
    expect(mismatch.reading.units[0].quote_status).toBe('unverified');
  });

  it('rejects a frozen plan after reading units are trimmed (#13)', async () => {
    const mock = await fixtureReading({ noPdf: true, abstract });
    notesFixture(mock);
    const reading = await mock.makeExcerpt(abstract, {});
    const preview = await mock.call(previewTool);
    expect(preview.status).toBe('preview');
    const snapshotPath = join(dataDir, 'close-readings', 'user-123', item_key, 'reading.json');
    const saved = JSON.parse(await readFile(snapshotPath, 'utf8'));
    expect(saved.units.length).toBeGreaterThan(0);
    saved.units = [];
    await writeFile(snapshotPath, JSON.stringify(saved));
    await expect(mock.apply(preview.plan_hash)).rejects.toThrow(/plan_stale/u);
    const refreshed = await mock.call(previewTool);
    expect(await mock.apply(refreshed.plan_hash)).toMatchObject({ status: 'created' });
    expect(reading.revision).toBe(refreshed.revision);
  });

  it('binds revision, annotation snapshot, channel and handles marker loss, duplicate notes and a missing cloud parent', async () => {
    const mock = await fixtureReading();
    const { notes, writes } = notesFixture(mock);
    await mock.makeExcerpt();
    const firstPreview = await mock.call(previewTool);
    const local = new LocalWebClient({ fetchImpl: async () => { throw new Error('Wrong channel must not read or write'); } });
    await expect(mock.call(previewTool, { dry_run: false, confirm_plan_hash: firstPreview.plan_hash }, { ...mock.ctx, web: local }))
      .rejects.toThrow(/library or write channel/u);
    const snapshotPath = join(dataDir, 'close-readings', 'user-123', item_key, 'reading.json');
    const savedReading = JSON.parse(await readFile(snapshotPath, 'utf8'));
    savedReading.annotations_snapshot.attachments[0].count++;
    await writeFile(snapshotPath, JSON.stringify(savedReading));
    await expect(mock.apply(firstPreview.plan_hash)).rejects.toThrow(/snapshot changed/u);
    const preview = await mock.call(previewTool);
    await mock.makeExcerpt();
    await expect(mock.apply(preview.plan_hash)).rejects.toThrow(/changed after preview/u);

    const plan = await mock.call(previewTool);
    const created = await mock.apply(plan.plan_hash);
    const next = await mock.call(previewTool);
    const managed = notes.get(created.note_key)!;
    const managedHtml = managed.data.note;
    managed.data.note = '<p>Marker removed by user.</p>';
    expect(await mock.apply(next.plan_hash)).toMatchObject({ status: 'conflict' });
    expect((await mock.call(previewTool)).action).toMatchObject({ decision: 'conflict' });
    managed.data.note = managedHtml;
    notes.set('DUPLNOTE', note('DUPLNOTE', managedHtml));
    expect((await mock.call(previewTool)).action.reason).toMatch(/duplicate/i);
    notes.delete('DUPLNOTE');
    managed.data.deleted = true;
    expect((await mock.call(previewTool)).action.reason).toMatch(/trash/u);
    mock.items.delete(item_key);
    expect((await mock.call(previewTool)).action.reason).toMatch(/sync a desktop-only parent/iu);
    expect(writes).toHaveLength(1);
  });

  it('imports on a fresh machine, re-verifies changed note quotes, and requires takeover without a baseline', async () => {
    const mock = await fixtureReading();
    const { notes, loseResponse } = notesFixture(mock);
    await mock.makeExcerpt();
    const preview = await mock.call(previewTool);
    loseResponse();
    expect((await mock.apply(preview.plan_hash)).status).toBe('failed');
    const applied = await mock.apply(preview.plan_hash);
    expect(applied.status).toBe('unchanged');
    const secondDir = join(dataDir, 'second-machine');
    const secondCtx = { ...mock.ctx, config: { ...mock.ctx.config, dataDir: secondDir } };
    const imported = await mock.call('close_reading_import_notes', {}, secondCtx);
    expect(imported.results).toMatchObject([{ status: 'verified' }]);
    expect(imported.reading.units[0]).toMatchObject({ quote, quote_status: 'verified', page: 1, attachment_key });
    await mock.initReview();
    await cp(join(dataDir, 'reviews'), join(secondDir, 'reviews'), { recursive: true });
    const { candidates } = await mock.browse({}, secondCtx);
    expect(candidates).toMatchObject([{ unit_id: imported.reading.units[0].unit_id, revision: imported.revision, quote }]);
    const promoted = await mock.call('close_reading_promote', {
      slug, revision: candidates[0].revision,
      units: [{ unit_id: candidates[0].unit_id, claim: 'Imported verified quote', claim_type: 'finding' }],
    }, secondCtx);
    expect(promoted.results[0]).toMatchObject({ status: 'accepted' });
    const noBaseline = await mock.call(previewTool, {}, secondCtx);
    expect(noBaseline.action).toMatchObject({ decision: 'conflict', reason: expect.stringMatching(/no local write baseline/u) });
    const takeover = await mock.call(previewTool, { takeover: true }, secondCtx);
    expect(takeover.action.decision).toBe('update');

    const managed = notes.get(applied.note_key)!;
    managed.data.note = managed.data.note.replace(quote, 'That quote was never in this fixture.');
    const altered = await mock.call('close_reading_import_notes', {}, secondCtx);
    expect(altered.results).toMatchObject([{ status: 'rejected', reason: 'not_found' }]);
    expect(altered.reading.units).toHaveLength(1);
    expect(altered.reading.units[0]).toMatchObject({ quote_status: 'not_found' });
    expect(altered.reading.units[0].page).toBeUndefined();

    mock.pdfFiles.set(attachment_key, await readFile(fixture('en-two-column.pdf')));
    const mismatched = await mock.call('close_reading_import_notes', {}, secondCtx);
    expect(mismatched.results).toMatchObject([{ status: 'rejected', reason: 'text_hash_mismatch' }]);
    expect(mismatched.reading.units[0]).toMatchObject({ quote_status: 'unverified' });
    expect(await mock.browse({}, secondCtx)).toMatchObject({ total: 0, reading_count: 1, candidates: [] });
    mock.children.set(item_key, []);
    expect((await mock.call('close_reading_import_notes', {}, secondCtx)).results).toMatchObject([
      { status: 'rejected', reason: 'attachment_missing' },
    ]);
  });
});

describe('review_passages close-reading source', () => {
  it('browses eligible units by item and section without changing the annotations source', async () => {
    const mock = await fixtureReading();
    mock.children.set(attachment_key, [
      annotation('HIGHLITE', 'highlight', quote, { annotationComment: 'Private comment.' }),
      annotation('UNDERLIN', 'underline', methodQuote),
      annotation('NOTE2020', 'note', quote, { annotationComment: 'Sticky note.' }),
      annotation('NOTFOUND', 'highlight', 'This selection is absent from the PDF.'),
    ]);
    const directory = await mock.initReview();
    const highlightRef = `annotation:${attachment_key}:HIGHLITE:user_highlight`;
    const excerpt = gold['en-single-column.pdf'].quotes[2]!.quote;
    const reading = await mock.submit((await mock.prepare()).revision, {
      sections: { results: [highlightRef, 'analysis', 'excerpt'], methods: [`annotation:${attachment_key}:UNDERLIN:user_underline`] },
      units: [
        { kind: 'ai_excerpt', ref: 'excerpt', quote: excerpt, attachment_key },
        { kind: 'ai_synthesis', ref: 'analysis', claim: 'A plateau occurred.', supports: [highlightRef] },
      ],
    });
    expect(reading.units.find(({ annotation_key }) => annotation_key === 'NOTFOUND')?.quote_status).toBe('not_found');
    const reads = mock.router.getItemChildren.mock.calls.length;
    const result = await mock.browse({ item_keys: [item_key], section: 'results', limit: 1 });
    expect(result).toMatchObject({
      total: 2, reading_count: 1, item_total: 1,
      items: [{ item_key, reading_status: 'available', pdf_status: 'present' }],
      candidates: [{
        item_key, revision: reading.revision, kind: 'user_highlight', sections: ['results'], quote_status: 'verified',
        quote, attachment_key, page: 1, page_label: '1187', page_source: 'exact', support_tier: 'full_text',
      }],
    });
    expect((await mock.browse({ section: 'results', offset: 1 })).candidates).toMatchObject([{ kind: 'ai_excerpt', quote: excerpt }]);
    expect((await mock.browse({ section: 'methods', query: 'INTERFEROMETRY' })).candidates).toMatchObject([{ kind: 'user_underline' }]);
    expect((await mock.browse()).candidates.map(({ kind }: { kind: string }) => kind)).toEqual(['user_highlight', 'user_underline', 'ai_excerpt']);
    expect(await mock.browse({ item_keys: ['OUTSIDE'] })).toMatchObject({ total: 0, item_total: 0, reading_count: 0 });
    expect(await mock.browse({ item_offset: 1 })).toMatchObject({ total: 3, item_total: 1, items: [] });
    expect(mock.router.getItemChildren).toHaveBeenCalledTimes(reads);
    expect((await readEvidence(directory)).cards).toEqual([]);
    expect(await mock.browse({ source: 'annotations', limit: 1 })).toMatchObject({
      total: 2, candidates: [{ annotation_key: 'HIGHLITE', comment: 'Private comment.', corpus_source: true }],
    });
  });

  it('reports whether an empty candidate list has missing readings and PDFs', async () => {
    const mock = await fixtureReading({ scanned: true, abstract });
    const withoutPdf = 'NOPDF';
    mock.items.set(withoutPdf, article(withoutPdf, { abstractNote: abstract }));
    await mock.initReview([item_key, withoutPdf]);
    expect(await mock.browse()).toMatchObject({
      total: 0, reading_count: 0, item_total: 2,
      items: [
        { item_key: withoutPdf, reading_status: 'missing', pdf_status: 'missing', corpus_text_status: 'abstract_only', text_notice: '仅有摘要' },
        { item_key, reading_status: 'missing', pdf_status: 'present', corpus_text_status: 'abstract_only', text_notice: '仅有摘要' },
      ],
    });
  });
});

describe('close-reading evidence promotion', () => {
  const request = (unit_id: string, claim = 'Fixture evidence') => ({ unit_id, claim, claim_type: 'finding' });

  it('only promotes eligible units with the current corpus attachment and hash, and rejects stale duplicates', async () => {
    const mock = await fixtureReading();
    mock.children.set(attachment_key, [annotation('HIGHLITE', 'highlight', quote, { annotationComment: quote })]);
    mock.children.set(supplement, [annotation('UNDERLIN', 'underline', supplementQuote, { parentItem: supplement })]);
    const directory = await mock.initReview();
    const reading = await mock.submit((await mock.prepare()).revision, { units: [{
      kind: 'ai_synthesis', ref: 'analysis', claim: 'A plateau occurred.', supports: [`annotation:${attachment_key}:HIGHLITE:user_highlight`],
    }] });
    const id = (kind: Reading['units'][number]['kind']) => reading.units.find((unit) => unit.kind === kind)!.unit_id;
    const highlight = id('user_highlight');
    const listed = await mock.browse();
    expect(listed.candidates).toMatchObject([{ unit_id: highlight, revision: reading.revision }]);
    const promote = (units: ReturnType<typeof request>[], revision?: number) => mock.call('close_reading_promote', { slug, units, revision });
    expect((await promote([
      request(listed.candidates[0].unit_id), request(id('user_comment')), request(id('ai_synthesis')), request(id('user_underline')),
    ], listed.candidates[0].revision)).results).toMatchObject([
      { status: 'accepted' },
      { status: 'rejected', reason: 'unit_is_not_an_eligible_verified_quote' },
      { status: 'rejected', reason: 'unit_is_not_an_eligible_verified_quote' },
      { status: 'rejected', reason: 'attachment_does_not_match_corpus_source' },
    ]);
    await expect(promote([request(highlight, 'Stale selection')], reading.revision)).rejects.toThrow('revision changed');
    expect((await promote([request(highlight)])).results).toMatchObject([{ status: 'duplicate' }]);
    const newContents = Buffer.concat([mock.pdfFiles.get(attachment_key)!, Buffer.from('\n ')]);
    mock.pdfFiles.set(attachment_key, newContents);
    await mock.submit((await mock.prepare()).revision);
    expect(await mock.browse()).toMatchObject({ total: 0, reading_count: 1, candidates: [] });
    expect((await promote([request(highlight)])).results).toMatchObject([{ status: 'rejected', reason: 'content_does_not_match_corpus_source' }]);
    await buildReviewCorpus(directory, mock.ctx, { force: true });
    expect((await promote([request(highlight)])).results).toMatchObject([{ status: 'rejected', reason: 'stale_duplicate' }]);
    const saved = await mock.call('close_reading_get');
    const [card] = (await readEvidence(directory)).cards;
    expect(card).toMatchObject({ schema_version: '1.0', quote, attachment_key, support_tier: 'full_text' });
    expect(saved.reading.units.find(({ unit_id }: any) => unit_id === highlight).promoted_in).toEqual([
      { library: mock.library, slug, card_id: card!.card_id, content_sha256: card!.content_sha256 },
    ]);
  });

  it('promotes verified abstract quotes at the abstract support tier', async () => {
    const mock = await fixtureReading({ noPdf: true, abstract });
    const directory = await mock.initReview();
    const reading = await mock.makeExcerpt(abstract, {});
    const listed = await mock.browse();
    expect(listed.candidates).toMatchObject([{
      unit_id: reading.units[0]!.unit_id, quote: abstract, quote_status: 'verified', text_notice: '仅有摘要',
      attachment_key: null, text_source: 'abstract', page_source: 'none', support_tier: 'abstract',
    }]);
    expect(listed.candidates[0].page).toBeUndefined();
    const result = await mock.call('close_reading_promote', { slug, units: [request(listed.candidates[0].unit_id)] });
    expect(result.results).toMatchObject([{ status: 'accepted' }]);
    expect((await readEvidence(directory)).cards).toMatchObject([{
      schema_version: '1.0', support_tier: 'abstract', attachment_key: null, page_source: 'none', page: null,
    }]);
  });
});
