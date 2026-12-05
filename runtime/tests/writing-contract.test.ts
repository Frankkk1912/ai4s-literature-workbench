import { readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';

const directory = new URL('../../skills/literature-writing/', import.meta.url);
const skill = await readFile(new URL('SKILL.md', directory), 'utf8');
const contract = await readFile(new URL('references/writing-contract.md', directory), 'utf8');

describe.each([['writing skill', skill], ['writing contract', contract]])('%s', (_name, text) => {
  it('instructs reviews and introductions to display, import, and promote before outlining', () => {
    expect(text).toMatch(/reviews? (?:or|and) introductions?/iu);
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
