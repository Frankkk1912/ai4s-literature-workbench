import { join } from 'node:path';
import { z } from 'zod';
import { maskCode, parseDraftMarkers, type DraftReference } from './draft-markers.js';
import { loadDraftSources, resolveDraftReference } from './draft-sources.js';
import { readReviewFile } from './project.js';

const outlineSchema = z.object({
  schema_version: z.literal('1.0').optional(),
  sections: z.array(z.object({
    section_id: z.string().optional(),
    title: z.string().optional(),
    claims: z.array(z.object({
      claim_id: z.string().trim().min(1),
      text: z.string(),
      card_ids: z.array(z.string()),
    })),
  })),
});

interface OutlineClaim {
  claim_id: string;
  line?: number;
  text: string;
  references: DraftReference[];
}
interface OutlineSection {
  title: string;
  claims: OutlineClaim[];
  children: OutlineSection[];
}

function jsonSections(raw: string): OutlineSection[] {
  return outlineSchema.parse(JSON.parse(raw)).sections.map((section, index) => ({
    title: section.title || section.section_id || `Section ${index + 1}`,
    children: [],
    claims: section.claims.map(({ card_ids, ...claim }) => ({
      ...claim, references: card_ids.map((key) => ({ kind: 'card', key })),
    })),
  }));
}

function markdownSections(raw: string): OutlineSection[] {
  const sections: OutlineSection[] = [];
  const stack: Array<{ level: number; section: OutlineSection }> = [];
  let section: OutlineSection | undefined;
  let bullet: { line: number; prose: string[] } | undefined;
  const flush = () => {
    if (!bullet || !section) return;
    const prose = bullet.prose.join('\n');
    const markers = parseDraftMarkers(prose);
    let cursor = 0;
    const text = markers.map((marker) => {
      const before = prose.slice(cursor, marker.start);
      cursor = marker.end;
      return before;
    }).join('') + prose.slice(cursor);
    section.claims.push({
      claim_id: `line-${bullet.line}`, line: bullet.line, text: text.trim(),
      references: markers.flatMap(({ references }) => references),
    });
    bullet = undefined;
  };
  for (const [index, line] of maskCode(raw).split(/\r\n?|\n/u).entries()) {
    const heading = /^ {0,3}(#{1,6})[ \t]+(.*)$/u.exec(line);
    const list = /^\s*(?:[-+*]|\d+[.)])(?:[ \t]+|$)/u.exec(line);
    if (heading) {
      flush();
      const level = heading[1]!.length;
      while (stack.length && stack.at(-1)!.level >= level) stack.pop();
      section = { title: heading[2]!.replace(/\s+#+\s*$/u, '').trim(), claims: [], children: [] };
      (stack.at(-1)?.section.children ?? sections).push(section);
      stack.push({ level, section });
    } else if (list) {
      flush();
      if (!section) {
        section = { title: 'Outline', claims: [], children: [] };
        sections.push(section);
      }
      const prefix = list[0].length;
      bullet = { line: index + 1, prose: [line.slice(prefix)] };
    } else if (bullet && line.trim()) {
      bullet.prose.push(line);
    } else {
      flush();
    }
  }
  flush();
  return sections;
}

const SEVERITY = {
  empty_claim: 'error', duplicate_claim_id: 'error', unknown_card: 'error', unknown_item: 'error',
  fabricated_key: 'error', unsupported_claim: 'error', unsupported_section: 'error',
  abstract_only_support: 'warning', single_source: 'info', coverage_gap: 'info',
} as const;
interface OutlineIssue {
  code: keyof typeof SEVERITY;
  message: string;
  section?: string;
  claim_id?: string;
  line?: number;
  reference_key?: string;
}

export async function checkReviewOutline(directory: string, options: { outline_text?: string; outline_file?: string } = {}) {
  const filename = options.outline_file ?? 'outline.json';
  const raw = options.outline_text ?? await readReviewFile(join(directory, filename));
  if (raw === undefined) throw new Error(`Outline file not found: ${filename}.`);
  const format = options.outline_text !== undefined || /\.(?:md|markdown)$/iu.test(filename) ? 'markdown' : 'json';
  const sections = format === 'json' ? jsonSections(raw) : markdownSections(raw);
  const sources = await loadDraftSources(directory);
  const issues: OutlineIssue[] = [];
  const cited = new Set<string>();
  const claimIds = new Set<string>();

  let section_count = 0;
  let claim_count = 0;
  let supported_claims = 0;
  function checkSection(section: OutlineSection): boolean {
    section_count++;
    let supported = false;
    for (const claim of section.claims) {
      claim_count++;
      const add = (code: OutlineIssue['code'], message: string, reference_key?: string) =>
        issues.push({ code, message, section: section.title, claim_id: claim.claim_id, line: claim.line, reference_key });
      const itemKeys = new Set<string>();
      const support = new Set<string>();
      const nonEmpty = /[\p{L}\p{N}]/u.test(claim.text);
      if (!nonEmpty) add('empty_claim', 'Claim text is empty.');
      if (claimIds.has(claim.claim_id)) add('duplicate_claim_id', 'Claim ID is repeated.');
      claimIds.add(claim.claim_id);
      for (const ref of claim.references) {
        const result = resolveDraftReference(ref, sources);
        if ('code' in result) {
          const name = result.card?.item_key ?? ref.key;
          add(result.code, `Cannot resolve ${name} (${result.code}).`, name);
          continue;
        }
        cited.add(result.item.item_key);
        if (result.card) {
          itemKeys.add(result.item.item_key);
          support.add(result.card.support_tier);
        }
      }
      if (!support.size) add('unsupported_claim', 'Claim needs at least one resolved evidence card.');
      else if (nonEmpty) {
        supported = true;
        supported_claims++;
        if (support.size === 1 && support.has('abstract')) add('abstract_only_support', 'Only abstracts support this claim.');
        if (itemKeys.size === 1) add('single_source', 'All supporting cards come from one item.');
      }
    }
    for (const child of section.children) {
      if (checkSection(child)) supported = true;
    }
    if (!supported) issues.push({ code: 'unsupported_section', section: section.title, message: 'Section has no supported claims.' });
    return supported;
  }
  for (const section of sections) checkSection(section);
  if (!sections.length) issues.push({ code: 'unsupported_section', message: 'Outline has no sections or claims.' });
  const uncited_item_keys = [...sources.items.keys()].filter((key) => !cited.has(key)).sort();
  if (uncited_item_keys.length) issues.push({ code: 'coverage_gap', message: `Uncited corpus items: ${uncited_item_keys.join(', ')}.` });
  const by_code = Object.fromEntries(Object.keys(SEVERITY).map((code) => [code, 0])) as Record<OutlineIssue['code'], number>;
  const findings = issues.map((issue) => {
    by_code[issue.code]++;
    return { ...issue, severity: SEVERITY[issue.code] };
  });
  const summary = { section_count, claim_count, supported_claims, cited_items: cited.size, uncited_items: uncited_item_keys.length, by_code };
  const report = [
    `Outline check: ${supported_claims}/${claim_count} claims supported across ${section_count} section(s). ${cited.size}/${sources.items.size} corpus items cited.`,
    ...findings.map(({ severity, section, claim_id, line, message }) =>
      `- ${severity.toUpperCase()} ${[section, line ? `line ${line}` : claim_id].filter(Boolean).join(' / ')} ${message}`.replace(/  +/gu, ' ')),
  ].join('\n');
  return { format, ok: !findings.some(({ severity }) => severity === 'error'), summary, uncited_item_keys, issues: findings, report };
}
