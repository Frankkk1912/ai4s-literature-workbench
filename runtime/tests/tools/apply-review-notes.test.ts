import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RateLimitedFetcher } from '../../src/api/http.js';
import { WebApiClient } from '../../src/api/web-client.js';
import { buildReviewCorpus } from '../../src/features/review/corpus.js';
import { addReviewEvidence } from '../../src/features/review/evidence-store.js';
import { zoteroApplyReviewNotes as tool } from '../../src/tools/apply-review-notes.js';
import { article, fixture, gold, itemsScope, pdf, reviewMock } from '../features/review/helpers.js';

const quote = gold['en-single-column.pdf'].quotes[0]!.quote;
const slug = 'test-review';
const firstClaim = 'The plateau recorded <5 & unchanged.';
const submit = (item_key: string, claim: string) => ({ item_key, claim, quote, claim_type: 'finding' as const });
type NoteData = { itemType: string; parentItem: string; note: string; tags?: Array<{ tag: string }>; deleted?: boolean };
type Note = { key: string; version: number; data: NoteData };

let dataDir: string;
beforeEach(async () => { dataDir = await mkdtemp(join(tmpdir(), 'ai4s-review-notes-')); });
afterEach(async () => { await rm(dataDir, { recursive: true, force: true }); });

async function setup(itemKeys = ['PARENT1']) {
  const mock = reviewMock(dataDir);
  for (const key of itemKeys) {
    mock.items.set(key, article(key));
    mock.children.set(key, [pdf('PDFFILE')]);
  }
  mock.pdfFiles.set('PDFFILE', await readFile(fixture('en-single-column.pdf')));
  const directory = await mock.init(itemsScope(itemKeys));
  await buildReviewCorpus(directory, mock.ctx);
  const added = await addReviewEvidence(directory, itemKeys.map((key) => submit(key, firstClaim)));
  expect(added.results.every(({ status }) => status === 'accepted')).toBe(true);

  const notes = new Map<string, Note>();
  notes.set('HUMANNTE', { key: 'HUMANNTE', version: 2, data: {
    itemType: 'note', parentItem: 'PARENT1', note: '<h1>AI4S-Evidence: test-review</h1><p>Personal notes.</p>',
  } });
  let version = 20;
  const writes: Array<{ method: string; key: string }> = [];
  const loseResponseFor = new Set<string>();
  const raceOn = new Set<string>();
  const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
    const uri = new URL(url);
    expect(uri.origin).toBe('https://zotero.fixture.test');
    const match = /^\/users\/123\/items(?:\/([A-Z0-9]+))?(\/children)?$/u.exec(uri.pathname);
    if (!match) throw new Error(`Unexpected mock URL: ${uri.pathname}`);
    const [, key, children] = match;
    const method = init?.method ?? 'GET';
    const headers = { 'last-modified-version': String(version) };
    if (method === 'GET' && key && children) {
      const rows = [...notes.values()].filter(({ data }) => data.parentItem === key);
      const start = Number(uri.searchParams.get('start') ?? 0);
      return Response.json(rows.slice(start, start + 100), { headers: { ...headers, 'Total-Results': String(rows.length) } });
    }
    if (method === 'GET' && key) {
      const item = mock.items.get(key) ?? notes.get(key);
      return item ? Response.json(item, { headers }) : new Response(null, { status: 404 });
    }
    if (method === 'POST' && !key) {
      const [{ key: noteKey, version: expected, ...data }] = JSON.parse(String(init?.body));
      writes.push({ method, key: noteKey });
      expect(noteKey).toMatch(/^[2-9A-HJ-NP-Z]{8}$/u);
      expect(expected).toBe(0);
      expect(new Headers(init?.headers).has('Zotero-Write-Token')).toBe(false);
      if (notes.has(noteKey)) return Response.json({ failed: { 0: { key: noteKey, code: 412, message: 'Conflict' } } }, { headers });
      // Zotero can wrap note HTML in its editor schema container.
      data.note = `<div data-schema-version="9">\n${data.note}\n</div>`;
      notes.set(noteKey, { key: noteKey, version: ++version, data });
      if (loseResponseFor.delete(data.parentItem)) throw new Error('Lost fixture response after the write committed');
      return Response.json({ successful: { 0: { key: noteKey, version } } }, { headers: { 'last-modified-version': String(version) } });
    }
    if (method === 'PATCH' && key) {
      writes.push({ method, key });
      const note = notes.get(key)!;
      if (raceOn.delete(key)) {
        note.version = ++version;
        note.data.note += '<p>Concurrent edit.</p>';
      }
      if (Number(new Headers(init?.headers).get('If-Unmodified-Since-Version')) !== note.version) {
        return new Response('Stale version', { status: 412, headers });
      }
      const patch = JSON.parse(String(init?.body));
      expect(Object.keys(patch)).toEqual(['note']);
      Object.assign(note.data, patch);
      note.version = ++version;
      return new Response(null, { status: 204, headers: { 'last-modified-version': String(version) } });
    }
    throw new Error(`Unexpected mock request: ${method} ${uri.pathname}`);
  });
  const ctx = {
    ...mock.ctx,
    web: new WebApiClient({ apiKey: 'MOCK', baseUrl: 'https://zotero.fixture.test', fetcher: new RateLimitedFetcher({ fetchImpl }) }),
  };
  async function call(args: Record<string, unknown> = {}) {
    const result = await tool.handler({ slug, ...args }, ctx);
    return result.structuredContent as Record<string, any>;
  }
  const apply = (plan_hash: string) => call({ dry_run: false, confirm_plan_hash: plan_hash });
  return { directory, ctx, call, apply, notes, writes, loseResponseFor, raceOn };
}

describe('zotero_apply_review_notes', () => {
  it('rejects confirm_plan_hash while dry_run is still true and previews as preview (#38)', async () => {
    const { call, apply, writes } = await setup();
    const preview = await call();
    expect(preview).toMatchObject({ dry_run: true, status: 'preview' });
    await expect(call({ confirm_plan_hash: preview.plan_hash })).rejects.toThrow(/dry_run is still true/u);
    expect(writes).toEqual([]);
    const receipt = await apply(preview.plan_hash);
    expect(receipt).toMatchObject({ dry_run: false, status: 'complete' });
  });

  it('previews and hash-checks notes, syncs one per item, updates only owned notes and skips unchanged notes', async () => {
    const { directory, call, apply, notes, writes } = await setup();
    const preview = await call();
    expect(preview).toMatchObject({ dry_run: true, status: 'preview', summary: { create: 1 }, actions: [
      { item_key: 'PARENT1', decision: 'create', card_ids: ['EC-PARENT1-0001'] },
    ] });
    expect(preview.actions[0].note_html).toContain('<h1>AI4S-Evidence: test-review</h1>');
    expect(preview.actions[0].note_html).toContain('[AI4S-Evidence-Note:v1:test-review:PARENT1]');
    expect(preview.actions[0].note_html).toContain('[AI4S-Evidence-Card:v1:EC-PARENT1-0001]');
    expect(preview.actions[0].note_html).toContain('Page:</strong> 1187');
    expect(preview.actions[0].note_html).toContain('The plateau recorded &lt;5 &amp; unchanged.');
    expect(preview.actions[0].note_html).toContain(quote);
    expect(writes).toEqual([]);
    expect((await call()).plan_hash).toBe(preview.plan_hash);
    await expect(apply(`sha256:${'0'.repeat(64)}`)).rejects.toThrow('No review note plan');
    const raw = await readFile(preview.plan_path, 'utf8');
    await writeFile(preview.plan_path, raw.replace('plateau recorded', 'altered claim'));
    await expect(apply(preview.plan_hash)).rejects.toThrow('hash mismatch');
    expect(writes).toEqual([]);
    await writeFile(preview.plan_path, raw);

    const receipt = await apply(preview.plan_hash);
    const key = receipt.results[0].note_key;
    expect(receipt).toMatchObject({ status: 'complete', summary: { created: 1, pending: 0 }, results: [
      { item_key: 'PARENT1', note_key: key, outcome: 'created', zotero_version: 21 },
    ] });
    expect(JSON.parse(await readFile(receipt.receipt_path, 'utf8'))).toMatchObject({ plan_hash: preview.plan_hash, status: 'complete' });
    expect((await apply(preview.plan_hash)).summary.unchanged).toBe(1);
    expect((await call()).summary.unchanged).toBe(1);
    expect(writes).toEqual([{ method: 'POST', key }]);

    const userNote = structuredClone(notes.get('HUMANNTE')!);
    notes.get(key)!.data.tags = [{ tag: 'keep' }];
    await addReviewEvidence(directory, [submit('PARENT1', 'Another interpretation of the same evidence.')]);
    await expect(apply(preview.plan_hash)).rejects.toThrow('Evidence changed');
    const update = await call();
    expect(update.actions).toMatchObject([{ decision: 'update', expected_version: 21, note_key: key }]);
    expect((await apply(update.plan_hash)).summary.updated).toBe(1);
    expect(writes).toEqual([{ method: 'POST', key }, { method: 'PATCH', key }]);
    expect(notes.get(key)?.data.note).toContain('EC-PARENT1-0002');
    expect(notes.get(key)?.data.tags).toEqual([{ tag: 'keep' }]);
    expect(notes.get('HUMANNTE')).toEqual(userNote);
    expect(notes.size).toBe(2);
  });

  it('recovers from a lost response and resumes without creating duplicates', async () => {
    const { call, apply, notes, writes, loseResponseFor } = await setup(['PARENT1', 'PARENT2']);
    const preview = await call();
    loseResponseFor.add('PARENT1');
    const initial = await apply(preview.plan_hash);
    expect(initial).toMatchObject({ status: 'partial', summary: { failed: 1, created: 1 } });
    const retry = await apply(preview.plan_hash);
    expect(retry).toMatchObject({ status: 'complete', summary: { unchanged: 2, failed: 0 } });
    expect(retry.receipt_path).not.toBe(initial.receipt_path);
    expect(writes).toHaveLength(2);
    expect(notes.size).toBe(3);
  });

  it('checks for version conflicts at write time and can apply a refreshed plan', async () => {
    const { directory, call, apply, notes, raceOn } = await setup();
    const created = await apply((await call()).plan_hash);
    const key = created.results[0].note_key;
    await addReviewEvidence(directory, [submit('PARENT1', 'One more evidence card for this item.')]);
    const preview = await call();
    raceOn.add(key);
    expect(await apply(preview.plan_hash)).toMatchObject({ status: 'partial', summary: { conflict: 1 } });
    expect((await apply(preview.plan_hash)).summary.conflict).toBe(1);
    expect(notes.get(key)?.data.note).toContain('Concurrent edit.');
    expect((await apply((await call()).plan_hash)).summary.updated).toBe(1);
    expect(notes.get(key)?.data.note).toContain('EC-PARENT1-0002');
  });

  it('blocks duplicate managed markers and preserves both notes for inspection', async () => {
    const { call, apply, notes, writes } = await setup();
    const created = await apply((await call()).plan_hash);
    const duplicate = structuredClone(notes.get(created.results[0].note_key)!);
    duplicate.key = 'DUPLNOTE';
    notes.set(duplicate.key, duplicate);
    const preview = await call();
    expect(preview).toMatchObject({ summary: { conflict: 1 }, actions: [{ reason: 'Multiple notes carry the same review marker.' }] });
    expect((await apply(preview.plan_hash)).summary.conflict).toBe(1);
    expect(writes).toHaveLength(1);
  });

  it('safely rejects a competing unmarked item using the same key', async () => {
    const { call, apply, notes, writes } = await setup();
    const preview = await call();
    const key = preview.actions[0].note_key;
    const human = structuredClone(notes.get('HUMANNTE')!);
    notes.set(key, { ...human, key });
    expect((await apply(preview.plan_hash)).summary.conflict).toBe(1);
    expect(notes.get(key)?.data).toEqual(human.data);
    expect(writes).toEqual([{ method: 'POST', key }]);
  });
});
