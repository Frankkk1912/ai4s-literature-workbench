import { join } from 'node:path';
import { z } from 'zod';
import { maskCode, maskComments, parseDraftMarkers, type DraftReference } from './draft-markers.js';
import { loadDraftSources, resolveDraftReference } from './draft-sources.js';
import { readReviewFile } from './project.js';
import { ABSTRACT_ONLY_LABEL, requiredMoves, type WritingMode } from './writing-standard.js';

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
  move_id?: string;
  claims: OutlineClaim[];
  children: OutlineSection[];
}

/** Canonical move ids plus bilingual heading aliases (longest match first). */
export const MOVE_ALIASES: Record<string, readonly string[]> = {
  field_context: ['field_context', '领域背景', '研究背景', '背景'],
  mechanism: ['mechanism', '分子机制', '机制', '关键关系'],
  knowledge_gap: ['knowledge_gap', '知识空缺', '知识空白', '证据空白', '空白', '缺口'],
  rationale_hypothesis: ['rationale_hypothesis', '立项依据', '研究假设', '假说', '立题'],
  study_aim: ['study_aim', '研究目的', '研究目标', '目的'],
};

const KNOWN_MOVE_IDS = new Set(Object.keys(MOVE_ALIASES));

function stripHeadingNumber(title: string): string {
  return title.replace(/^\s*(?:\d+[.)、．]|(?:[一二三四五六七八九十]+)、)\s*/u, '').trim();
}

/** Resolve a markdown/JSON heading to a writing-mode move id. */
export function resolveMoveId(title: string, explicit?: string): string | undefined {
  const candidate = (explicit ?? '').trim();
  if (candidate && KNOWN_MOVE_IDS.has(candidate)) return candidate;
  const cleaned = stripHeadingNumber(title);
  if (!cleaned) return candidate || undefined;
  const first = cleaned.split(/\s+/u, 1)[0] ?? '';
  if (KNOWN_MOVE_IDS.has(first)) return first;
  // Prefer longer aliases so "领域背景" wins over "背景".
  const aliases = Object.entries(MOVE_ALIASES).flatMap(([move, names]) =>
    names.filter((name) => name !== move).map((name) => ({ move, name })));
  aliases.sort((a, b) => b.name.length - a.name.length);
  for (const { move, name } of aliases) {
    if (
      cleaned === name
      || cleaned.startsWith(`${name} `)
      || cleaned.startsWith(`${name}：`)
      || cleaned.startsWith(`${name}:`)
      || cleaned.startsWith(name) && !/\p{L}|\p{N}/u.test(cleaned.slice(name.length, name.length + 1) || ' ')
    ) {
      return move;
    }
  }
  return candidate || undefined;
}

function jsonSections(raw: string, ignoreComments: boolean): OutlineSection[] {
  return outlineSchema.parse(JSON.parse(raw)).sections.map((section, index) => {
    const title = section.title || section.section_id || `Section ${index + 1}`;
    return {
      title,
      move_id: resolveMoveId(title, section.section_id),
      children: [],
      claims: section.claims.map(({ claim_id, text, card_ids }) => ({
        claim_id, text: ignoreComments ? maskComments(maskCode(text)) : text,
        references: card_ids.map((key) => ({ kind: 'card', key })),
      })),
    };
  });
}

function markdownSections(raw: string, ignoreComments: boolean): OutlineSection[] {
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
  const codeMasked = maskCode(raw);
  const visible = ignoreComments ? maskComments(codeMasked) : codeMasked;
  for (const [index, line] of visible.split(/\r\n?|\n/u).entries()) {
    const heading = /^ {0,3}(#{1,6})[ \t]+(.*)$/u.exec(line);
    const list = /^\s*(?:[-+*]|\d+[.)])(?:[ \t]+|$)/u.exec(line);
    if (heading) {
      flush();
      const level = heading[1]!.length;
      while (stack.length && stack.at(-1)!.level >= level) stack.pop();
      const title = heading[2]!.replace(/\s+#+\s*$/u, '').trim();
      section = { title, move_id: resolveMoveId(title), claims: [], children: [] };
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
const STANDARD_SEVERITY = { missing_required_move: 'error', missing_abstract_only_label: 'error' } as const;
const ALL_SEVERITIES = { ...SEVERITY, ...STANDARD_SEVERITY };
interface OutlineIssue {
  code: keyof typeof ALL_SEVERITIES;
  message: string;
  section?: string;
  claim_id?: string;
  line?: number;
  reference_key?: string;
}

export async function checkReviewOutline(directory: string, options: {
  outline_text?: string; outline_file?: string; writing_mode?: WritingMode;
} = {}) {
  const { writing_mode } = options;
  const filename = options.outline_file ?? 'outline.json';
  const raw = options.outline_text ?? await readReviewFile(join(directory, filename));
  if (raw === undefined) throw new Error(`Outline file not found: ${filename}.`);
  const format = options.outline_text !== undefined || /\.(?:md|markdown)$/iu.test(filename) ? 'markdown' : 'json';
  const sections = format === 'json' ? jsonSections(raw, !!writing_mode) : markdownSections(raw, !!writing_mode);
  const sources = await loadDraftSources(directory);
  const issues: OutlineIssue[] = [];
  const cited = new Set<string>();
  const claimIds = new Set<string>();
  const supportedMoves = new Set<string>();

  let section_count = 0;
  let claim_count = 0;
  let supported_claims = 0;
  const singleSourceClaims: Array<{ claim_id: string; line?: number; section: string }> = [];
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
        if (support.size === 1 && support.has('abstract')) {
          add('abstract_only_support', 'Only abstracts support this claim.');
          if (writing_mode && !claim.text.includes(ABSTRACT_ONLY_LABEL)) {
            add('missing_abstract_only_label', `Add ${ABSTRACT_ONLY_LABEL} to this claim.`);
          }
        }
        if (itemKeys.size === 1) singleSourceClaims.push({ claim_id: claim.claim_id, line: claim.line, section: section.title });
      }
    }
    if (supported && section.move_id) supportedMoves.add(section.move_id);
    for (const child of section.children) {
      if (checkSection(child)) supported = true;
    }
    if (!supported) issues.push({ code: 'unsupported_section', section: section.title, message: 'Section has no supported claims.' });
    return supported;
  }
  for (const section of sections) checkSection(section);
  // #33: fold per-claim single_source noise into one summary so coverage_gap stays visible.
  if (singleSourceClaims.length) {
    issues.push({
      code: 'single_source',
      message: `${singleSourceClaims.length} claim(s) are single-source (all supporting cards come from one item).`,
    });
  }
  if (!sections.length) issues.push({ code: 'unsupported_section', message: 'Outline has no sections or claims.' });
  const required_moves = writing_mode ? requiredMoves[writing_mode] : [];
  const covered_moves = required_moves.filter((move) => supportedMoves.has(move));
  const missing_moves = required_moves.filter((move) => !supportedMoves.has(move));
  for (const move of missing_moves) {
    const aliases = (MOVE_ALIASES[move] ?? [move]).filter((name) => name !== move).slice(0, 4).join('/');
    const aliasHint = aliases ? ` (aliases: ${aliases})` : '';
    issues.push({
      code: 'missing_required_move',
      section: move,
      message: `No section maps to move \`${move}\`${aliasHint}; name a section starting with that id or a known alias, or use outline.json with section_id. Required move also needs at least one claim citing a saved evidence card directly under its section.`,
    });
  }
  const uncited_item_keys = [...sources.items.keys()].filter((key) => !cited.has(key)).sort();
  if (uncited_item_keys.length) issues.push({ code: 'coverage_gap', message: `Uncited corpus items: ${uncited_item_keys.join(', ')}.` });
  const severities = writing_mode ? ALL_SEVERITIES : SEVERITY;
  const by_code = Object.fromEntries(Object.keys(severities).map((code) => [code, 0])) as Partial<Record<OutlineIssue['code'], number>>;
  const findings = issues.map((issue) => {
    by_code[issue.code] = (by_code[issue.code] ?? 0) + 1;
    return { ...issue, severity: ALL_SEVERITIES[issue.code] };
  });
  const summary = { section_count, claim_count, supported_claims, cited_items: cited.size, uncited_items: uncited_item_keys.length, by_code };
  const report = [
    `Outline check: ${supported_claims}/${claim_count} claims supported across ${section_count} section(s). ${cited.size}/${sources.items.size} corpus items cited.`,
    ...(writing_mode ? [`Required moves covered: ${covered_moves.length}/${required_moves.length} (${writing_mode}).`] : []),
    ...findings.map(({ severity, section, claim_id, line, message }) =>
      `- ${severity.toUpperCase()} ${[section, line ? `line ${line}` : claim_id].filter(Boolean).join(' / ')} ${message}`.replace(/  +/gu, ' ')),
  ].join('\n');
  return {
    format, ok: !findings.some(({ severity }) => severity === 'error'), summary, uncited_item_keys, issues: findings, report,
    ...(writing_mode && { writing_mode, required_moves, covered_moves, missing_moves }),
  };
}
