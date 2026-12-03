import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { reviewDirectory } from '../../src/features/review/project.js';
import { tools } from '../../src/tools/index.js';
import type { ToolContext } from '../../src/registry/registry.js';
import { article, fixture, gold, pdf, reviewMock } from '../features/review/helpers.js';

let dataDir: string;
beforeEach(async () => { dataDir = await mkdtemp(join(tmpdir(), 'ai4s-review-tool-')); });
afterEach(async () => { await rm(dataDir, { recursive: true, force: true }); });
const tool = (name: string) => tools.find((definition) => definition.name === name)!;
const call = async (name: string, args: Record<string, unknown>, ctx: ToolContext) => {
  const definition = tool(name);
  return definition.handler(z.object(definition.inputSchema).parse(args), ctx);
};
const slug = 'fixture-review';
const init = { slug, question: 'What did the fixture find?', language: 'en', scope: { item_keys: ['ENITEM01'] } };

describe('review tool handlers', () => {
  it.each([
    ['review_project_init', { ...init, slug: '../escape' }],
    ['review_corpus_build', { slug, zotero_data_dir: './relative' }],
    ['review_passages', { slug, query: 'test', limit: 31 }],
    ['review_evidence_add', { slug, cards: [] }],
    ['review_evidence_list', { slug, support_tier: 'search_record' }],
  ])('validates input for %s', async (name, args) => {
    await expect(call(name, args, reviewMock(dataDir).ctx)).rejects.toBeInstanceOf(z.ZodError);
  });

  it('initializes idempotently with citation defaults and handles conflicting project settings', async () => {
    const { ctx, library } = reviewMock(dataDir);
    const created = await call('review_project_init', init, ctx);
    const existing = await call('review_project_init', { ...init, scope: { item_keys: ['ENITEM01', 'ENITEM01'] } }, ctx);
    expect(created.structuredContent).toMatchObject({ status: 'created', project: {
      scope: { collection_key: null, include_subcollections: false, item_keys: ['ENITEM01'] },
      citation: { style: 'vancouver', locale: 'en-US' }, schema_version: '1.0',
    } });
    expect(existing.structuredContent).toMatchObject({ status: 'existing', project: created.structuredContent?.project });
    await expect(call('review_project_init', { ...init, question: 'A conflicting question' }, ctx)).rejects.toThrow('overwrite: true');
    const overwritten = await call('review_project_init', { ...init, language: 'zh', overwrite: true, citation: { style: 'apa' } }, ctx);
    expect(overwritten.structuredContent).toMatchObject({ status: 'overwritten', project: { citation: { style: 'apa', locale: 'zh-CN' } } });
    const directory = reviewDirectory(dataDir, library, slug);
    expect(JSON.parse(await readFile(join(directory, 'project.json'), 'utf8'))).toEqual(overwritten.structuredContent?.project);
    await expect(call('review_project_init', { ...init, slug: 'empty-review', scope: {} }, ctx)).rejects.toThrow('collection_key');
  });

  it('builds, searches, verifies, and lists through the registered handlers', async () => {
    const mock = reviewMock(dataDir);
    mock.items.set('ENITEM01', article('ENITEM01', { abstractNote: 'Private abstract text' }));
    mock.children.set('ENITEM01', [pdf('ENFILE01')]);
    mock.pdfFiles.set('ENFILE01', await readFile(fixture('en-single-column.pdf')));
    await call('review_project_init', init, mock.ctx);
    const build = await call('review_corpus_build', { slug }, mock.ctx);
    expect(build.structuredContent).toMatchObject({ total: 1, processed: 1 });
    expect(JSON.stringify(build)).not.toContain('Private abstract text');
    expect(JSON.stringify(build)).not.toContain('silver plateau');

    const passages = await call('review_passages', { slug, query: 'silver plateau', limit: 1 }, mock.ctx);
    expect(passages.structuredContent).toMatchObject({ passages: [{ item_key: 'ENITEM01', page_label: '1187', paragraph: 1 }] });
    const cards = { item_key: 'ENITEM01', quote: gold['en-single-column.pdf'].quotes[0]!.quote, claim: 'The calibration recorded a plateau.', claim_type: 'finding' };
    const added = await call('review_evidence_add', { slug, cards }, mock.ctx);
    expect(added.structuredContent).toMatchObject({ results: [{ status: 'accepted', card_id: 'EC-ENITEM01-0001' }] });
    expect(JSON.stringify(added)).not.toContain('silver plateau');
    const listed = await call('review_evidence_list', { slug, item_keys: ['ENITEM01'], format: 'csv' }, mock.ctx);
    expect(listed.structuredContent).toMatchObject({ total: 1, cards: [{ card_id: 'EC-ENITEM01-0001', quote: cards.quote }], format: 'csv' });

    await call('review_project_init', { ...init, question: 'Different question', overwrite: true }, mock.ctx);
    await expect(call('review_passages', { slug, query: 'silver plateau' }, mock.ctx)).rejects.toThrow('settings changed');
    expect((await call('review_evidence_list', { slug }, mock.ctx)).structuredContent?.total).toBe(1);
  });
});
