import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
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
    ['review_project_init', { ...init, citation: { style: 'https://example.com/styles/nature' } }],
    ['review_corpus_build', { slug, zotero_data_dir: './relative' }],
    ['review_passages', { slug, query: 'test', limit: 31 }],
    ['review_outline_check', { slug, outline_file: '../outline.json' }],
    ['review_outline_check', { slug, writing_mode: 'review' }],
    ['review_evidence_add', { slug, cards: [] }],
    ['review_evidence_list', { slug, support_tier: 'search_record' }],
    ['review_verify_draft', { project_dir: './relative', draft_text: '# Draft' }],
    ['review_verify_draft', { slug, draft_text: '# Draft', writing_mode: 'review' }],
    ['review_export', { slug, draft_text: '# Draft', format: 'pdf' }],
    ['review_export', { slug, draft_text: '# Draft', format: 'docx', style: '../nature' }],
    ['zotero_apply_review_notes', { slug, dry_run: false, confirm_plan_hash: 'wrong' }],
  ])('validates input for %s', async (name, args) => {
    await expect(call(name, args, reviewMock(dataDir).ctx)).rejects.toBeInstanceOf(z.ZodError);
  });

  it('validates draft and project selectors before reading files', async () => {
    const { ctx } = reviewMock(dataDir);
    await expect(call('review_verify_draft', { slug, draft_text: 'Text', draft_file: 'draft.md' }, ctx))
      .rejects.toThrow('either draft_text or draft_file');
    await expect(call('review_verify_draft', { project_dir: join(dataDir, 'user-123', slug), draft_text: 'Text' }, ctx))
      .rejects.toThrow('managed review project directory');
    await expect(call('review_export', { draft_text: 'Text', format: 'docx' }, ctx))
      .rejects.toThrow('either slug or project_dir');
    await expect(call('review_passages', { slug }, ctx)).rejects.toThrow('Provide query');
    await expect(call('review_outline_check', { slug, outline_text: '# Heading', outline_file: 'outline.json' }, ctx))
      .rejects.toThrow('either outline_text or outline_file');
    await expect(call('zotero_apply_review_notes', { slug, dry_run: false }, ctx)).rejects.toThrow('confirm_plan_hash');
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
    const overwritten = await call('review_project_init', {
      ...init, language: 'zh', overwrite: true, citation: { style: 'http://www.zotero.org/styles/apa' },
    }, ctx);
    expect(overwritten.structuredContent).toMatchObject({ status: 'overwritten', project: { citation: { style: 'apa', locale: 'zh-CN' } } });
    const directory = reviewDirectory(dataDir, library, slug);
    expect(JSON.parse(await readFile(join(directory, 'project.json'), 'utf8'))).toEqual(overwritten.structuredContent?.project);
    await expect(call('review_project_init', { ...init, slug: 'empty-review', scope: {} }, ctx)).rejects.toThrow('collection_key');
    const custom = await call('review_project_init', {
      ...init, slug: 'nature-review', citation: { style: 'https://www.zotero.org/styles/nature' },
    }, ctx);
    expect(custom.structuredContent).toMatchObject({ status: 'created', project: { citation: { style: 'nature' } } });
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

    const directory = reviewDirectory(dataDir, mock.library, slug);
    await writeFile(join(directory, 'outline.json'), JSON.stringify({ sections: [{
      title: 'Calibration', claims: [
        { claim_id: 'C1', text: 'A plateau occurred.', card_ids: ['EC-ENITEM01-0001'] },
        { claim_id: 'C2', text: ' ', card_ids: ['EC-ENITEM01-0002'] },
      ],
    }, { title: 'Discussion', claims: [] }] }));
    const outline = await call('review_outline_check', { slug }, mock.ctx);
    expect(outline.structuredContent).toMatchObject({ ok: false, format: 'json', summary: { by_code: {
      empty_claim: 1, unknown_card: 1, unsupported_claim: 1, unsupported_section: 1, single_source: 1,
    } } });
    expect(outline.content[0]?.text).toContain('Calibration / C2');

    const draft = 'The chamber recorded a plateau [@EC-ENITEM01-0001, p. 1187].';
    const audit = await call('review_verify_draft', { slug, draft_text: draft }, mock.ctx);
    expect(audit.structuredContent).toMatchObject({ ok: true, summary: { errors: 0, marker_count: 1 } });
    expect(audit.structuredContent).not.toHaveProperty('report_path');
    await expect(readFile(join(directory, 'verification.json'))).rejects.toMatchObject({ code: 'ENOENT' });

    await writeFile(join(directory, 'manuscript.md'), draft);
    const saved = await call('review_verify_draft', { project_dir: directory, draft_file: 'manuscript.md', write_report: true }, mock.ctx);
    expect(saved.structuredContent).toMatchObject({ ok: true, report_path: join(directory, 'verification.json') });
    const [{ id, sentence_sha256, quotes_sha256 }] = saved.structuredContent!.semantic_skeleton as Array<Record<string, string>>;
    const semantic = await call('review_verify_draft', {
      slug, draft_text: draft,
      apply_semantic: [{ id, sentence_sha256, quotes_sha256, verdict: 'supported', rationale: 'The quote states the plateau directly.' }],
    }, mock.ctx);
    expect(semantic.structuredContent).toMatchObject({ summary: { semantic: { supported: 1, pending: 0 } } });
    mock.items.get('ENITEM01').csljson = JSON.stringify([{ type: 'article-journal', title: 'Calibration study' }]);
    const exported = await call('review_export', { project_dir: directory, draft_file: 'manuscript.md', format: 'markdown' }, mock.ctx);
    expect(exported.structuredContent).toMatchObject({
      style: 'vancouver', style_id: 'vancouver', path: join(directory, 'exports', 'draft.vancouver.md'),
      content: expect.stringContaining('The chamber recorded a plateau (1).'),
      bibliography_audit: [{ citation_locators: '1187', evidence_page_labels: '1187' }],
    });
    const exportAudit = await readFile(join(directory, 'exports', 'draft.vancouver.md.audit.md'), 'utf8');
    expect(exportAudit).toContain('| Citation locators | Exact evidence pages |');
    expect(exportAudit).toContain('| supported | 1187 | 1187 |');
    expect(JSON.parse(await readFile(join(directory, 'evidence.jsonl'), 'utf8'))).toMatchObject({
      page: 1, page_label: '1187', page_source: 'exact',
    });

    await call('review_project_init', { ...init, question: 'Different question', overwrite: true }, mock.ctx);
    await expect(call('review_passages', { slug, query: 'silver plateau' }, mock.ctx)).rejects.toThrow('settings changed');
    expect((await call('review_evidence_list', { slug }, mock.ctx)).structuredContent?.total).toBe(1);
  });

  it('checks nested Markdown sections, card support and corpus coverage with line numbers', async () => {
    const mock = reviewMock(dataDir);
    const quote = 'The calibration recorded a plateau in the simulated field.';
    mock.items.set('A', article('A', { abstractNote: quote }));
    mock.items.set('B', article('B'));
    mock.items.set('C', article('C'));
    await call('review_project_init', { ...init, scope: { item_keys: ['A', 'B', 'C'] } }, mock.ctx);
    await call('review_corpus_build', { slug }, mock.ctx);
    await call('review_evidence_add', { slug, cards: { item_key: 'A', quote, claim: 'A plateau occurred.', claim_type: 'finding' } }, mock.ctx);
    const markdown = [
      '# Review', '## Findings', '- A plateau occurred',
      '  [@EC-A-0001] [@item:B].', '## Gaps', '- [@item:Z]',
      '- A bare source is listed [@item:B].', '```', '- Ignore [@item:C]', '```',
    ].join('\n');
    const directory = reviewDirectory(dataDir, mock.library, slug);
    await writeFile(join(directory, 'outline.md'), markdown);
    const result = await call('review_outline_check', { slug, outline_file: 'outline.md' }, mock.ctx);
    expect(result.structuredContent).toMatchObject({
      ok: false, format: 'markdown', uncited_item_keys: ['C'],
      summary: { section_count: 3, supported_claims: 1, cited_items: 2, by_code: {
        empty_claim: 1, unknown_item: 1, abstract_only_support: 1, single_source: 1, unsupported_section: 1,
      } },
      issues: expect.arrayContaining([expect.objectContaining({ code: 'unknown_item', line: 6, section: 'Gaps' })]),
    });
    expect((await call('review_outline_check', {
      slug, outline_text: '# Findings\n- A plateau occurred [@EC-A-0001].',
    }, mock.ctx)).structuredContent).toMatchObject({ ok: true });
  });

  it('checks mode-specific outline moves and abstract labels through the registered validators', async () => {
    const mock = reviewMock(dataDir);
    const quote = 'The calibration recorded a plateau in the simulated field.';
    const card = 'EC-A-0001';
    const claim = 'A plateau occurred';
    mock.items.set('A', article('A', { abstractNote: quote }));
    await call('review_project_init', { ...init, scope: { item_keys: ['A'] } }, mock.ctx);
    await call('review_corpus_build', { slug }, mock.ctx);
    await call('review_evidence_add', { slug, cards: { item_key: 'A', quote, claim, claim_type: 'finding' } }, mock.ctx);

    const introMoves = ['field_context', 'mechanism', 'knowledge_gap', 'study_aim'];
    const directory = reviewDirectory(dataDir, mock.library, slug);
    await writeFile(join(directory, 'outline.json'), JSON.stringify({ sections: introMoves.map((section_id, index) => ({
      section_id, title: `Move ${index + 1}`,
      claims: [{ claim_id: `C${index + 1}`, text: `${claim} (仅有摘要).`, card_ids: [card] }],
    })) }));
    const intro = await call('review_outline_check', { slug, writing_mode: 'manuscript_introduction' }, mock.ctx);
    expect(intro.structuredContent).toMatchObject({ ok: true, covered_moves: introMoves, missing_moves: [] });
    expect(intro.content[0]?.text).toContain('Required moves covered: 4/4');

    const proposalMoves = [...introMoves.slice(0, 3), 'rationale_hypothesis'];
    const outline_text = [
      '# 开题报告背景',
      '## field_context 领域背景', `- ${claim} (仅有摘要) [@${card}].`,
      '## mechanism 机制', `- ${claim} \`仅有摘要\` [@${card}].`,
      '## knowledge_gap 知识空白', `- ${claim} <!-- 仅有摘要 --> [@${card}].`,
      '## rationale_hypothesis 立项依据', `- ${claim} [@item:A].`,
      '### study_aim 研究目的', `- ${claim} (仅有摘要) [@${card}].`,
    ].join('\n');
    const writing_mode = 'proposal_background';
    const proposal = await call('review_outline_check', { slug, outline_text, writing_mode }, mock.ctx);
    expect(proposal.structuredContent).toMatchObject({
      ok: false, required_moves: proposalMoves, covered_moves: proposalMoves.slice(0, 3), missing_moves: ['rationale_hypothesis'],
      summary: { by_code: { missing_required_move: 1, missing_abstract_only_label: 2 } },
    });
    const fixed = await call('review_outline_check', {
      slug, writing_mode, outline_text: outline_text.replaceAll('`仅有摘要`', '仅有摘要')
        .replace('<!-- 仅有摘要 -->', '仅有摘要').replace('[@item:A]', `(仅有摘要) [@${card}]`),
    }, mock.ctx);
    expect(fixed.structuredContent).toMatchObject({ ok: true, covered_moves: proposalMoves, missing_moves: [] });

    const draft_text = `${claim} [@${card}].`;
    const plain = (await call('review_verify_draft', { slug, draft_text }, mock.ctx)).structuredContent;
    expect(plain).toMatchObject({ ok: true, summary: { by_code: { abstract_only_support: 1 } } });
    expect(plain).not.toHaveProperty('summary.by_code.missing_abstract_only_label');
    const draft = await call('review_verify_draft', { slug, draft_text, writing_mode }, mock.ctx);
    expect(draft.structuredContent).toMatchObject({ ok: false, writing_mode,
      issues: expect.arrayContaining([expect.objectContaining({ code: 'missing_abstract_only_label', line: 1 })]),
    });
  });

  it('folds many single_source outline claims into one summary info (#33)', async () => {
    const mock = reviewMock(dataDir);
    const quote = 'The calibration recorded a plateau in the simulated field.';
    mock.items.set('A', article('A', { abstractNote: quote }));
    await call('review_project_init', { ...init, scope: { item_keys: ['A'] } }, mock.ctx);
    await call('review_corpus_build', { slug }, mock.ctx);
    await call('review_evidence_add', { slug, cards: { item_key: 'A', quote, claim: 'A plateau occurred', claim_type: 'finding' } }, mock.ctx);
    const lines = Array.from({ length: 9 }, (_, index) => `- Claim ${index + 1} [@EC-A-0001].`);
    const result = await call('review_outline_check', {
      slug, outline_text: ['# Findings', '## Results', ...lines].join('\n'),
    }, mock.ctx);
    expect(result.structuredContent).toMatchObject({
      ok: true,
      summary: { by_code: { single_source: 1 } },
    });
    const singles = (result.structuredContent as { issues: Array<{ code: string; message: string }> }).issues
      .filter((issue) => issue.code === 'single_source');
    expect(singles).toEqual([expect.objectContaining({
      message: '9 claim(s) are single-source (all supporting cards come from one item).',
    })]);
  });

  it('maps Chinese numbered and alias-only headings to writing-mode moves (#25)', async () => {
    const mock = reviewMock(dataDir);
    const quote = 'The calibration recorded a plateau in the simulated field.';
    const card = 'EC-A-0001';
    const claim = 'A plateau occurred';
    mock.items.set('A', article('A', { abstractNote: quote }));
    await call('review_project_init', { ...init, scope: { item_keys: ['A'] } }, mock.ctx);
    await call('review_corpus_build', { slug }, mock.ctx);
    await call('review_evidence_add', { slug, cards: { item_key: 'A', quote, claim, claim_type: 'finding' } }, mock.ctx);

    const claimLine = `- ${claim} (仅有摘要) [@${card}].`;
    const numbered = [
      '# 论文引言',
      '## 1. 研究背景', claimLine,
      '## 2. 分子机制', claimLine,
      '## 3. 知识空缺', claimLine,
      '## 4. 研究目的', claimLine,
    ].join('\n');
    const numberedResult = await call('review_outline_check', {
      slug, outline_text: numbered, writing_mode: 'manuscript_introduction',
    }, mock.ctx);
    expect(numberedResult.structuredContent).toMatchObject({
      ok: true, covered_moves: ['field_context', 'mechanism', 'knowledge_gap', 'study_aim'], missing_moves: [],
    });
    expect(numberedResult.content[0]?.text).toContain('Required moves covered: 4/4');

    const aliasesOnly = [
      '# 开题报告背景',
      '## 领域背景', claimLine,
      '## 机制', claimLine,
      '## 空白', claimLine,
      '## 立项依据', claimLine,
    ].join('\n');
    const aliasResult = await call('review_outline_check', {
      slug, outline_text: aliasesOnly, writing_mode: 'proposal_background',
    }, mock.ctx);
    expect(aliasResult.structuredContent).toMatchObject({
      ok: true, covered_moves: ['field_context', 'mechanism', 'knowledge_gap', 'rationale_hypothesis'], missing_moves: [],
    });

    const unmapped = await call('review_outline_check', {
      slug,
      writing_mode: 'manuscript_introduction',
      outline_text: ['# Draft', '## 1. 前言', claimLine].join('\n'),
    }, mock.ctx);
    expect(unmapped.structuredContent).toMatchObject({ ok: false, missing_moves: expect.arrayContaining(['field_context']) });
    const missing = (unmapped.structuredContent as { issues: Array<{ code: string; message: string }> }).issues
      .find((issue) => issue.code === 'missing_required_move');
    expect(missing?.message).toMatch(/No section maps to move `field_context`/u);
    expect(missing?.message).toMatch(/outline\.json with section_id/u);
  });

  it('lists Zotero highlights as paginated candidates and still requires a verbatim corpus hit', async () => {
    const mock = reviewMock(dataDir);
    const quote = gold['en-single-column.pdf'].quotes[0]!.quote;
    mock.items.set('ENITEM01', article('ENITEM01'));
    mock.children.set('ENITEM01', [pdf('ENFILE01', {}, 1000), pdf('ENFILE02')]);
    mock.pdfFiles.set('ENFILE01', await readFile(fixture('en-single-column.pdf')));
    const annotation = (key: string, parentItem: string, data: Record<string, unknown> = {}) => ({
      key, data: { itemType: 'annotation', annotationType: 'highlight', parentItem, annotationText: quote, ...data },
    });
    mock.children.set('ENFILE01', [
      annotation('AN1', 'ENFILE01', { annotationPosition: '{"pageIndex":0}', annotationPageLabel: '1187' }),
      annotation('AN2', 'ENFILE01', { annotationType: 'note' }),
      annotation('AN3', 'ENFILE01', { deleted: true }),
      annotation('AN4', 'OTHER', {}),
      annotation('AN5', 'ENFILE01', { annotationText: 'This highlighted wording does not occur anywhere in the PDF.' }),
    ]);
    mock.children.set('ENFILE02', [annotation('AN6', 'ENFILE02', { annotationPosition: { pageIndex: 4 } })]);
    await call('review_project_init', init, mock.ctx);
    await call('review_corpus_build', { slug }, mock.ctx);
    const highlights = await call('review_passages', { slug, source: 'annotations', limit: 1 }, mock.ctx);
    expect(highlights.structuredContent).toMatchObject({
      total: 3, candidates: [{ annotation_key: 'AN1', quote, page: 1, page_label: '1187', corpus_source: true }],
    });
    const alternate = await call('review_passages', { slug, source: 'annotations', offset: 1, query: quote }, mock.ctx);
    expect(alternate.structuredContent).toMatchObject({
      total: 2, candidates: [{ annotation_key: 'AN6', page: 5, page_label: null, corpus_source: false }],
    });
    const candidate = { item_key: 'ENITEM01', attachment_key: 'ENFILE01', claim: 'A plateau occurred.', claim_type: 'finding' };
    const add = await call('review_evidence_add', { slug, cards: [
      { ...candidate, quote },
      { ...candidate, quote: 'This highlighted wording does not occur anywhere in the PDF.' },
      { ...candidate, quote, attachment_key: 'ENFILE02' },
    ] }, mock.ctx);
    expect(add.structuredContent).toMatchObject({ results: [
      { status: 'accepted', page_label: '1187' },
      { status: 'rejected', reason: 'quote_not_found' },
      { status: 'rejected', reason: 'attachment_does_not_match_corpus_source' },
    ] });
  });

  it('still returns Zotero highlights when corpus text is missing and reports the gap (#35)', async () => {
    const mock = reviewMock(dataDir);
    const quote = 'A highlight that lives only on the PDF attachment.';
    mock.items.set('NOTEXT01', article('NOTEXT01', { abstractNote: 'Abstract fallback only.' }));
    mock.children.set('NOTEXT01', [pdf('NOTFILE1')]);
    // No pdfFiles / cloudText → corpus ends as abstract_only with pdf_text_unavailable.
    mock.children.set('NOTFILE1', [{
      key: 'ANTEXT1',
      data: {
        itemType: 'annotation', annotationType: 'highlight', parentItem: 'NOTFILE1',
        annotationText: quote, annotationPosition: '{"pageIndex":0}',
      },
    }]);
    await call('review_project_init', {
      slug, question: 'What did the fixture find?', language: 'en', scope: { item_keys: ['NOTEXT01'] },
    }, mock.ctx);
    await call('review_corpus_build', { slug }, mock.ctx);
    const missing = await call('review_passages', {
      slug, source: 'annotations', item_keys: ['NOTEXT01', 'MISSING1'],
    }, mock.ctx);
    expect(missing.structuredContent).toMatchObject({
      annotations_applied: true,
      annotations_skipped_reason: null,
      total: 1,
      candidates: [{
        item_key: 'NOTEXT01', annotation_key: 'ANTEXT1', quote, corpus_source: false,
      }],
      corpus_text_unavailable: [{
        item_key: 'NOTEXT01', annotation_count: 1, reason: 'corpus_text_unavailable',
      }],
      unavailable: [{ item_key: 'MISSING1', reason: 'not_in_corpus' }],
    });
  });
});
