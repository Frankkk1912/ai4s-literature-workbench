import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildReviewCorpus, loadReviewCorpus } from '../../../src/features/review/corpus.js';
import { addReviewEvidence } from '../../../src/features/review/evidence-store.js';
import { textHash, writeReviewFile } from '../../../src/features/review/project.js';
import { verifyReviewDraft } from '../../../src/features/review/verify.js';
import { article, fixture, gold, itemsScope, pdf, reviewMock } from './helpers.js';

const timing = gold['en-single-column.pdf'].quotes[2]!.quote;
const plateau = gold['en-single-column.pdf'].quotes[0]!.quote;
const statistics = 'Recorded HR was 0.75 (95% CI 0.60–0.92), with p < 0.05. 记录显示，计数降低了12%。';
const abstract = 'The separate chamber replicated the simulated calibration result.';
let dataDir: string;
let directory: string;

beforeEach(async () => {
  dataDir = await mkdtemp(join(tmpdir(), 'ai4s-review-audit-'));
  const mock = reviewMock(dataDir);
  mock.items.set('ITEMA', article('ITEMA'));
  mock.children.set('ITEMA', [pdf('PDFA')]);
  mock.pdfFiles.set('PDFA', await readFile(fixture('en-single-column.pdf')));
  mock.items.set('ITEMB', article('ITEMB'));
  mock.children.set('ITEMB', [pdf('PDFB')]);
  mock.cloudText.set('PDFB', { content: statistics });
  mock.items.set('ITEMC', article('ITEMC', { abstractNote: abstract }));
  directory = await mock.init(itemsScope(['ITEMA', 'ITEMB', 'ITEMC']));
  await buildReviewCorpus(directory, mock.ctx);
  const add = (item_key: string, quote: string) => ({ item_key, quote, claim: quote, claim_type: 'finding' as const });
  const { results } = await addReviewEvidence(directory, [
    add('ITEMA', timing), add('ITEMA', plateau), add('ITEMB', statistics), add('ITEMC', abstract),
  ]);
  expect(results.map((result) => result.status)).toEqual(['accepted', 'accepted', 'accepted', 'accepted']);
});
afterEach(async () => { await rm(dataDir, { recursive: true, force: true }); });

describe('review draft verification', () => {
  it('reports distinct citation, source, number and support errors with sentence locations', async () => {
    const corpus = await loadReviewCorpus(directory);
    corpus.entries.find((entry) => entry.item_key === 'ITEMB')!.content_sha256 = textHash('replaced attachment');
    await writeReviewFile(join(directory, 'corpus.json'), JSON.stringify(corpus));
    const draft = [
      'A plateau occurred [@EC-X].',
      'A plateau occurred [@EC-ITEMA-9999].',
      'A plateau occurred [@item:ITEMZ].',
      'The delay was 3–7 minutes [@EC-ITEMA-0002].', // A real card for a different claim
      'The delay was 8 minutes [@EC-ITEMA-0001, p. 999].',
      'The delay was 9 minutes.',
      '与上一组相比，计数降低。',
      'A separate chamber replicated the result [@EC-ITEMC-0001].',
      'The device recorded the result [@EC-ITEMB-0001].',
    ].join('\n\n');
    const report = await verifyReviewDraft(directory, draft, true);
    expect(report.ok).toBe(false);
    expect(report.summary.by_code).toMatchObject({
      fabricated_key: 1, unknown_card: 1, unknown_item: 1, number_mismatch: 2, page_mismatch: 1,
      uncited_claim: 2, abstract_only_support: 1, stale_hash: 1, quote_not_found: 1,
    });
    expect(report.issues.find(({ code }) => code === 'page_mismatch')).toMatchObject({
      severity: 'error', line: 9, column: 25, marker: '[@EC-ITEMA-0001, p. 999]',
      card_id: 'EC-ITEMA-0001', item_key: 'ITEMA',
    });
    expect(report.sentences[7]?.issue_codes).toContain('abstract_only_support');
    expect(report.semantic_skeleton[8]?.quotes).toEqual([]);
    expect(JSON.parse(await readFile(report.report_path!, 'utf8'))).toMatchObject({
      schema_version: '1.0', summary: report.summary, issues: report.issues, semantic_skeleton: report.semantic_skeleton,
    });
  });

  it('accepts a clean bilingual draft, and compares effect measures separately from their numeric magnitudes', async () => {
    const clean = [
      '# Results 2025',
      'The delay was 3–7 minutes [@EC-ITEMA-0001, p. 1187].',
      'Recorded HR was 0.750 (95% CI 0.60–0.92), with p < .05 [@EC-ITEMB-0001].',
      '计数降低了１２％［@EC-ITEMB-0001］。',
      'A plateau was recorded [@EC-ITEMA-0002; @EC-ITEMB-0001].',
    ].join('\n\n');
    const report = await verifyReviewDraft(directory, clean);
    expect(report).toMatchObject({ ok: true, summary: { errors: 0, warnings: 0, infos: 1, marker_count: 4 } });
    expect(report.issues).toEqual([expect.objectContaining({
      code: 'single_source', message: '3 sentence(s) are single-source (all resolved citations come from one item).',
    })]);
    expect(report.semantic_skeleton[1]).toMatchObject({ quotes: [statistics], verdict: null });
    const altered = await verifyReviewDraft(directory, 'Recorded OR was 0.75 with p > 0.05 [@EC-ITEMB-0001].');
    expect(altered.issues.find(({ code }) => code === 'number_mismatch')?.message).toMatch(/OR was 0\.75.*p > 0\.05/);
    await expect(readFile(join(directory, 'verification.json'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('ignores PMID/DOI digits, residue IDs, section refs, and superscripts for number_mismatch (#15)', async () => {
    const draft = [
      'Cys-483 and Ser12 in p38 and GPX4 were unchanged [@EC-ITEMC-0001].',
      '见第 6.2 节与 Figure 3 for Trx-1 [@EC-ITEMC-0001].',
      'The titer reached 10⁵ copies [@EC-ITEMC-0001].',
      'PMID 36480290 and doi:10.1089/ars.2021.0072 support the claim [@EC-ITEMC-0001].',
    ].join('\n\n');
    const report = await verifyReviewDraft(directory, draft);
    expect(report.summary.by_code?.number_mismatch ?? 0).toBe(0);
  });

  it('does not treat soft-wrapped Chinese lines as uncited sentence boundaries (#20)', async () => {
    const wrapped = [
      '另一个舱室复现了校准结果',
      '[@EC-ITEMC-0001]。',
    ].join('\n');
    const report = await verifyReviewDraft(directory, wrapped);
    expect(report.summary.sentence_count).toBe(1);
    expect(report.summary.by_code?.uncited_claim ?? 0).toBe(0);
    expect(report.sentences[0]?.markers).toEqual(['[@EC-ITEMC-0001]']);
  });

  it('ignores HTML comment markers on the default audit path (#16)', async () => {
    const draft = [
      '<!-- Example [@item:KEY] and [@EC-MISSING-0001] stay hidden -->',
      'A plateau was recorded [@EC-ITEMA-0002].',
    ].join('\n\n');
    const report = await verifyReviewDraft(directory, draft);
    expect(report.summary.marker_count).toBe(1);
    expect(report.summary.by_code?.unknown_item ?? 0).toBe(0);
    expect(report.summary.by_code?.unknown_card ?? 0).toBe(0);
    expect(report.sentences[0]?.markers).toEqual(['[@EC-ITEMA-0002]']);
  });

  it('downgrades meta-section and continuation uncited claims to info (#18)', async () => {
    const draft = [
      '## 局限',
      'Compared with prior work, retrieval was limited.',
      '',
      '## Results',
      'The delay was 3–7 minutes [@EC-ITEMA-0001]. The follow-on result increased compared with controls.',
      'We therefore infer an upstream mechanism [@no-citation].',
    ].join('\n');
    const report = await verifyReviewDraft(directory, draft);
    const uncited = report.issues.filter(({ code }) => code === 'uncited_claim');
    expect(uncited.length).toBeGreaterThanOrEqual(2);
    expect(uncited.every((issue) => issue.severity === 'info')).toBe(true);
    expect(report.summary.by_code?.fabricated_key ?? 0).toBe(0);
  });

  it('reports semantic_invalidated when a locator edit drops prior verdicts (#27)', async () => {
    const draft = 'The delay was 3–7 minutes [@EC-ITEMA-0001].';
    const first = await verifyReviewDraft(directory, draft, true);
    const entry = first.semantic_skeleton[0]!;
    await verifyReviewDraft(directory, draft, true, [{
      id: entry.id,
      sentence_sha256: entry.sentence_sha256,
      quotes_sha256: entry.quotes_sha256,
      verdict: 'supported',
      rationale: 'Matches the quote.',
    }]);
    const edited = 'The delay was 3–7 minutes [@EC-ITEMA-0001, p. 1187].';
    const report = await verifyReviewDraft(directory, edited);
    expect(report.semantic_invalidated).toBe(1);
    expect(report.semantic_skeleton[0]).toMatchObject({
      verdict: null, previous_verdict: 'supported', previous_rationale: 'Matches the quote.',
    });
  });

  it('warns when a full-text corpus item is cited without an evidence card (#17)', async () => {
    const report = await verifyReviewDraft(directory, 'A plateau was recorded [@item:ITEMA].');
    expect(report.issues.find(({ code }) => code === 'fulltext_item_without_card')).toMatchObject({
      severity: 'warning', item_key: 'ITEMA',
    });
    expect(report).toMatchObject({
      fulltext_audit_applied: false,
      fulltext_audit_skipped_reason: expect.stringContaining('[@EC-…]'),
    });
    // Without the warning this sentence would look like an ordinary pending semantic check.
    expect(report.semantic_skeleton[0]?.quotes).toEqual([]);
  });

  it('recognizes inline PMID/DOI citations and short-circuits when no markers exist (#14)', async () => {
    const corpus = await loadReviewCorpus(directory);
    const itemC = corpus.entries.find((entry) => entry.item_key === 'ITEMC')!;
    itemC.pmid = '36480290';
    itemC.doi = '10.1089/ars.2021.0072';
    await writeReviewFile(join(directory, 'corpus.json'), JSON.stringify(corpus));

    const cited = await verifyReviewDraft(
      directory,
      '另一个舱室复现了校准结果（PMID 36480290；doi:10.1089/ars.2021.0072）。',
    );
    expect(cited.summary.marker_count).toBe(2);
    expect(cited.summary.by_code?.uncited_claim ?? 0).toBe(0);
    expect(cited.sentences[0]?.item_keys).toEqual(['ITEMC']);

    const bare = await verifyReviewDraft(directory, '与上一组相比，计数降低。');
    expect(bare.summary).toMatchObject({ marker_count: 0, by_code: { no_markers_found: 1 } });
    expect(bare.issues.filter(({ code }) => code === 'uncited_claim')).toHaveLength(0);
    expect(bare.issues[0]).toMatchObject({ code: 'no_markers_found' });
  });

  it('flags paragraphs without verified cards and requires a visible label on abstract-only sentences in writing mode', async () => {
    const draft = [
      '# 论文引言', '',
      'The calibration result is the basis for this question.', '',
      'The separate chamber replicated the result [@item:ITEMC].', '',
      'The count decreased [@item:ITEMC].', '',
      'The chamber recorded a plateau',
      'in the calibration [@EC-ITEMA-0002].', '',
      '<!-- 🧪 Hidden [@EC-ITEMC-0001] -->',
      'A separate chamber replicated the result <!-- **仅有摘要** --> [@EC-ITEMC-0001].', '',
      '另一个舱室复现了校准结果（**仅有摘要**）［@EC-ITEMC-0001］。', '',
      'A plateau was recorded [@EC-ITEMA-0002; @EC-ITEMC-0001].', '',
      'We hypothesize that the calibration process causes a plateau.',
    ].join('\n');
    const plain = await verifyReviewDraft(directory, draft);
    expect(plain.issues.find(({ code }) => code === 'uncited_claim')).toMatchObject({ severity: 'error', line: 19 });
    expect(plain.summary.by_code).not.toHaveProperty('uncited_paragraph');
    expect(plain).not.toHaveProperty('writing_mode');

    const mode = 'manuscript_introduction';
    const report = await verifyReviewDraft(directory, draft, false, undefined, mode);
    expect(report).toMatchObject({ ok: false, writing_mode: mode, summary: { by_code: {
      uncited_paragraph: 4, uncited_claim: 2, missing_abstract_only_label: 1, abstract_only_support: 2,
    } } });
    expect(report.issues.filter(({ code }) => code === 'uncited_paragraph').map(({ line }) => line)).toEqual([3, 5, 7, 19]);
    expect(report.issues.find(({ code }) => code === 'missing_abstract_only_label')).toMatchObject({ severity: 'error', line: 13 });
    expect(report.issues.filter(({ code }) => code === 'uncited_claim')).toMatchObject([
      { severity: 'warning', line: 7 }, { severity: 'warning', line: 19 },
    ]);
    expect(report.semantic_skeleton.map(({ line }) => line)).toEqual([9, 13, 15, 17]);
    expect(report.semantic_skeleton[0]?.sentence).toContain('recorded a plateau\nin the calibration');

    const labeled = '另一个舱室复现了校准结果（**仅有摘要**）［@EC-ITEMC-0001］。';
    const { semantic_skeleton: [entry] } = await verifyReviewDraft(directory, labeled, false, undefined, mode);
    const { id, sentence_sha256, quotes_sha256 } = entry!;
    const applied = await verifyReviewDraft(directory, labeled, false, [
      { id, sentence_sha256, quotes_sha256, verdict: 'supported', rationale: 'The abstract reports the replication.' },
    ], mode);
    expect(applied).toMatchObject({ ok: true, writing_mode: mode, summary: { semantic: { pending: 0, supported: 1 } } });
    expect(JSON.parse(await readFile(applied.report_path!, 'utf8'))).toHaveProperty('writing_mode', mode);
  });

  it('applies partial batches, preserves earlier decisions and reports severity and pending counts', async () => {
    const draft = [
      'A calibration result was recorded [@EC-ITEMA-0001].',
      'A plateau was recorded [@EC-ITEMA-0002].',
      'The device recorded the result [@EC-ITEMB-0001].',
    ].join('\n\n');
    const skeleton = (await verifyReviewDraft(directory, draft)).semantic_skeleton;
    const verdictFor = (index: number, verdict: 'supported' | 'partial' | 'unsupported') => {
      const { id, sentence_sha256, quotes_sha256 } = skeleton[index]!;
      return { id, sentence_sha256, quotes_sha256, verdict, rationale: `Rationale for item ${index + 1}.` };
    };
    const partial = await verifyReviewDraft(directory, draft, false, [verdictFor(1, 'partial')]);
    expect(partial).toMatchObject({ ok: true, summary: { errors: 0, warnings: 1, semantic: { partial: 1, pending: 2 } } });
    const completed = await verifyReviewDraft(directory, draft, false, [verdictFor(0, 'supported'), verdictFor(2, 'unsupported')]);
    expect(completed).toMatchObject({ ok: false, summary: {
      errors: 1, warnings: 1, semantic: { supported: 1, partial: 1, unsupported: 1, pending: 0 },
    } });
    expect(completed.issues).toEqual(expect.arrayContaining([
      expect.objectContaining({ line: 3, severity: 'warning', code: 'claim_exceeds_evidence', message: 'Rationale for item 2.' }),
      expect.objectContaining({ line: 5, severity: 'error', code: 'semantic_unsupported', message: 'Rationale for item 3.' }),
    ]));
    const before = await readFile(completed.report_path!, 'utf8');
    for (const invalid of [
      { id: 'S-99-1' }, { verdict: 'guess' }, { sentence_sha256: textHash('wrong sentence') },
      { quotes_sha256: textHash('old quotes') }, { rationale: '   ' },
    ]) {
      await expect(verifyReviewDraft(directory, draft, false, [
        verdictFor(0, 'partial'), { ...verdictFor(2, 'unsupported'), ...invalid } as ReturnType<typeof verdictFor>,
      ])).rejects.toThrow();
      expect(await readFile(completed.report_path!, 'utf8')).toBe(before);
    }
    await expect(verifyReviewDraft(directory, draft, false, [verdictFor(0, 'partial'), verdictFor(0, 'supported')]))
      .rejects.toThrow('Duplicate semantic verdict ID');
    expect(await readFile(completed.report_path!, 'utf8')).toBe(before);
    expect((await verifyReviewDraft(directory, draft, true)).semantic_skeleton).toEqual(completed.semantic_skeleton);

    const corpus = await loadReviewCorpus(directory);
    corpus.entries.find((entry) => entry.item_key === 'ITEMB')!.content_sha256 = textHash('replaced attachment');
    await writeReviewFile(join(directory, 'corpus.json'), JSON.stringify(corpus));
    expect((await verifyReviewDraft(directory, draft)).summary.semantic).toMatchObject({ pending: 1, unsupported: 0 });
    await expect(verifyReviewDraft(directory, draft, false, [verdictFor(2, 'unsupported')])).rejects.toThrow('quotes hash');
    expect((await verifyReviewDraft(directory, draft.replace('device', 'chamber'))).summary.semantic.pending).toBe(3);
  });
});
