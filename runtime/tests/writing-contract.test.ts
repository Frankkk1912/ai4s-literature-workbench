import { readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import { requiredMoves } from '../src/features/review/writing-standard.js';

const directory = new URL('../../skills/literature-writing/', import.meta.url);
const skill = await readFile(new URL('SKILL.md', directory), 'utf8');
const contract = await readFile(new URL('references/writing-contract.md', directory), 'utf8');
const guide = await readFile(new URL('../../docs/traceable-reviews.md', import.meta.url), 'utf8');

describe.each([['writing skill', skill], ['writing contract', contract]])('%s', (_name, text) => {
  it('instructs all three modes to display, import, and promote before outlining', () => {
    expect(text).toMatch(/reviews?, proposal backgrounds?, (?:or|and) introductions?/iu);
    expect(text).toMatch(/`review_passages` with\s+`source: "close_reading"`/u);
    const workflow = text.slice(text.indexOf('`source: "close_reading"`'));
    const stages = [
      /display\w* (?:eligible )?verified/u,
      /`close_reading_import_notes`/u,
      /`close_reading_promote`/u,
      /`review_evidence_list`/u,
    ].map((stage) => workflow.search(stage));
    expect(stages.every((position, index) => position >= 0 && (index === 0 || position > stages[index - 1]!))).toBe(true);
    expect(workflow).toContain('[@EC-…]');
    expect(workflow).toContain('`ai_synthesis`');
    expect(workflow).toContain('`AI4S-Summary`');
  });

  it('restricts the labeled fallback and keeps abstract support visible on the card path', () => {
    expect(text).toMatch(/(?:only when|Only when)\b[^.]*no close reading and no PDF/u);
    expect(text).toContain('仅有摘要 · Title/abstract-only fallback');
    expect(text).toMatch(/Keep \*\*仅有摘要\*\* visible[^.]*abstract/u);
    expect(text).toMatch(/`ranked_all\.json`[\s\S]{0,150}\bselection\b/u);
  });
});

describe('proposal and introduction deliverable standard', () => {
  it.each([['writing skill', skill], ['writing contract', contract], ['user guide', guide]])('documents the modes and handoff checks in the %s', (_name, text) => {
    for (const term of [...Object.keys(requiredMoves), '开题报告背景', '立项依据', '论文引言', 'writing_mode',
      'review_outline_check', 'review_verify_draft', '仅有摘要', '[@EC-…]']) {
      expect(text).toContain(term);
    }
  });

  it('defines the move IDs and a reportable pre-delivery gate', () => {
    const checklist = contract.split('### 交付前检查 / Pre-delivery checklist')[1]!.split('## Bilingual Style')[0]!;
    expect(skill).toMatch(/run and report the\s+\*\*交付前检查 \/ Pre-delivery checklist\*\*/u);
    for (const moves of Object.values(requiredMoves)) {
      let prior = -1;
      for (const move of moves) {
        const index = contract.indexOf(`| \`${move}\` |`);
        expect(index).toBeGreaterThan(prior);
        expect(guide).toContain(`\`${move}\``);
        prior = index;
      }
    }
    for (const check of ['review_outline_check', 'review_verify_draft', 'card IDs', 'uncited_paragraph',
      '仅有摘要', 'zero errors', 'pending verdicts', 'provisional']) {
      expect(checklist).toContain(check);
    }
  });
});
