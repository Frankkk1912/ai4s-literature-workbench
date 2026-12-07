import { join } from 'node:path';
import { z } from 'zod';
import { loadCorpusPages } from './corpus-text.js';
import { segmentDraft, type DraftMarker, type DraftSentence } from './draft-markers.js';
import { loadDraftSources, resolveDraftReference } from './draft-sources.js';
import { normalizeForMatch } from './match-normalization.js';
import { readReviewFile, textHash, withReviewWrite, writeReviewFile } from './project.js';
import type { CorpusEntry, EvidenceCard } from './schemas.js';
import { locateQuote } from './text-layer.js';
import { ABSTRACT_ONLY_LABEL, type WritingMode } from './writing-standard.js';

const SEVERITIES = {
  fabricated_key: 'error',
  unknown_card: 'error',
  unknown_item: 'error',
  stale_hash: 'error',
  quote_not_found: 'error',
  page_mismatch: 'error',
  number_mismatch: 'error',
  uncited_claim: 'error',
  no_markers_found: 'error',
  fulltext_item_without_card: 'warning',
  abstract_only_support: 'warning',
  single_source: 'info',
  semantic_unsupported: 'error',
  semantic_partial: 'warning',
  /** Card quote ends mid-span; tool/context issue rather than author overclaim (#24). */
  quote_span_too_short: 'info',
  /** Semantic partial where the claim goes beyond the evidence (#24). */
  claim_exceeds_evidence: 'warning',
} as const;
const META_SECTION = /局限|证据空白|检索|方法|limitations?|methods?|search\s+strategy|evidence\s+gap/iu;
const SENTENCE_END = /[.!?。！？…]["'”’)»）\]]*\s*$/u;
const WRITING_SEVERITIES = {
  ...SEVERITIES, uncited_claim: 'warning', uncited_paragraph: 'warning', missing_abstract_only_label: 'error',
} as const;

const sha256 = z.string().regex(/^[a-f0-9]{64}$/u);
export const semanticVerdictSchema = z.object({
  id: z.string().regex(/^S-\d+-\d+$/u),
  sentence_sha256: sha256,
  quotes_sha256: sha256,
  verdict: z.enum(['supported', 'partial', 'unsupported']),
  rationale: z.string().trim().min(1).max(4_000),
}).strict();
export const semanticApplySchema = z.array(semanticVerdictSchema).min(1);
type SemanticVerdict = z.infer<typeof semanticVerdictSchema>;

type IssueCode = keyof typeof WRITING_SEVERITIES;
type IssueSeverity = typeof WRITING_SEVERITIES[IssueCode];

interface DraftIssue {
  code: IssueCode;
  severity: IssueSeverity;
  line: number;
  column: number;
  sentence: string;
  marker: string | null;
  card_id: string | null;
  item_key: string | null;
  message: string;
}

const CLAIM_WORDS = /\b(?:more|less|fewer|greater|higher|lower|better|worse|stronger|weaker|than|versus|vs\.?|compared|increase[ds]?|decrease[ds]?|reduc(?:e[ds]?|tion)|improv(?:e[ds]?|ement)|fell|rose|declin(?:e[ds]?|ing)|outperform(?:s|ed)?|caus(?:e[ds]?|ing|al)|due to|because|result(?:s|ed)? in|lead(?:s|ing)? to|led to|driv(?:e[ns]?|ing)|prevent(?:s|ed)?|therefore)\b|更高|更低|较高|较低|高于|低于|优于|劣于|多于|少于|相比|对比|增加|上升|下降|升高|提高|降低|减少|改善|导致|引起|造成|防止|由于|因为|因此|显著|倍/u;
const VALUE = String.raw`[+-]?(?:\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+(?:\.\d+)?|\.\d+)(?:e[+-]?\d+)?`;
const NUMBER = new RegExp(String.raw`(?<![\p{Script=Latin}\d.])${VALUE}(?:\s?%)?(?![\d]|\.\d)`, 'giu');
const MEASURE = new RegExp(String.raw`(?<![\p{Script=Latin}])(?<label>hazard ratios?|odds ratios?|confidence intervals?|[pP][ -]?values?|HR|OR|CI|[pP]|风险比|危险比|优势比|比值比|置信区间|可信区间|[pP]值)(?![\p{Script=Latin}])\s*(?<operator><=|>=|[<>=≤≥~≈]|:|was\b|of\b|为)?\s*[([]?\s*(?<first>${VALUE})(?:\s*(?:-|to\b|至|,|~)\s*(?<last>${VALUE}))?`, 'giu');
const CITATION_MARKERS = /\[@[^\]]*\]|［@[^\]]*］/gu;
const INLINE_PMID_DOI = /\b(?:PMID|pmid)\s*[:：]?\s*\d+\b|\b(?:doi|DOI)\s*[:：]?\s*10\.\S+/gu;
const RESIDUE_OR_PROTEIN = /\b(?:Cys|Ser|Thr|Tyr|Lys|Arg|His|Asp|Glu|Asn|Gln|Gly|Ala|Val|Leu|Ile|Met|Phe|Trp|Pro|p|GPX|NLRP|Trx|IL|TNF|NF)\s*-?\d+\b/giu;
const SECTION_OR_FIGURE = /第\s*[\d.]+\s*节|\b(?:Figure|Fig\.?|Table|Section|Chapter)\s*[\d.]+/giu;

function canonicalNumber(raw: string): string {
  const value = raw.replace(/[\s,%]/gu, '');
  const number = Number(value);
  // Keep scientific values that overflow or underflow instead of equating them to 0 or Infinity.
  const normalized = Number.isFinite(number) && (number !== 0 || !/[1-9]/u.test(value.split(/e/iu)[0]!))
    ? String(number) : value.toLowerCase();
  return raw.endsWith('%') ? normalized + '%' : normalized;
}

/** Strip citations / residue IDs / section refs and superscripts before quantity audit (#15). */
function prepareQuantityText(text: string): string {
  // Drop order-of-magnitude notation (10⁵) so superscript digits are not audited as quantities.
  const withoutSuperscripts = text
    .replace(/\d+[⁰¹²³⁴⁵⁶⁷⁸⁹]+/gu, ' ')
    .replace(/[⁰¹²³⁴⁵⁶⁷⁸⁹⁺⁻]/gu, '');
  return withoutSuperscripts
    .replace(CITATION_MARKERS, ' ')
    .replace(INLINE_PMID_DOI, ' ')
    .replace(RESIDUE_OR_PROTEIN, ' ')
    .replace(SECTION_OR_FIGURE, ' ');
}

function quantities(text: string): Map<string, string> {
  const normalized = normalizeForMatch(
    prepareQuantityText(text.replaceAll('&lt;', '<').replaceAll('&gt;', '>')),
  );
  const result = new Map<string, string>();
  for (const [raw] of normalized.matchAll(NUMBER)) result.set(canonicalNumber(raw), raw);
  for (const match of normalized.matchAll(MEASURE)) {
    const { label, operator, first, last } = match.groups!;
    if (label?.toLowerCase() === 'or' && label !== 'OR' && !operator) continue;
    const measure = /^(hr|hazard|风险比|危险比)/iu.test(label!) ? 'HR'
      : /^(or|odds|优势比|比值比)/iu.test(label!) ? 'OR'
      : /^(ci|confidence|置信区间|可信区间)/iu.test(label!) ? 'CI' : 'p';
    const comparison = operator === '≤' ? '<=' : operator === '≥' ? '>=' : operator === '~' ? '≈'
      : /^(?:<=|>=|[<>≈])$/u.test(operator ?? '') ? operator : '=';
    let key = measure + comparison + canonicalNumber(first!);
    if (last && measure === 'CI') key += ':' + canonicalNumber(last);
    result.set(key, match[0]);
  }
  return result;
}

function matchesPage(locator: string, card: EvidenceCard) {
  if (card.page_source !== 'exact') return false;
  const labels = [String(card.page), card.page_label].map((label) => label?.normalize('NFKC').toLowerCase());
  const [first, last] = locator.toLowerCase().split('–');
  if (!last) return labels.includes(first);
  return labels.some((label) => {
    if (/^\d+$/u.test(first!) && /^\d+$/u.test(last) && /^\d+$/u.test(label ?? '')) {
      return Number(first) <= Number(label) && Number(label) <= Number(last);
    }
    return label === first || label === last;
  });
}

async function loadSemanticReport(path: string): Promise<{ draft_sha256?: string; skeleton: SemanticVerdict[] }> {
  const raw = await readReviewFile(path);
  if (!raw) return { skeleton: [] };
  const saved = JSON.parse(raw);
  if (!Array.isArray(saved?.semantic_skeleton)) return { draft_sha256: saved?.draft_sha256, skeleton: [] };
  const skeleton: SemanticVerdict[] = [];
  for (const entry of saved.semantic_skeleton) {
    const parsed = semanticVerdictSchema.safeParse({
      id: entry?.id, sentence_sha256: entry?.sentence_sha256, quotes_sha256: entry?.quotes_sha256,
      verdict: entry?.verdict, rationale: entry?.rationale,
    });
    if (parsed.success) skeleton.push(parsed.data);
  }
  return { draft_sha256: saved?.draft_sha256, skeleton };
}

async function savedVerdicts(path: string, draftHash: string): Promise<Map<string, SemanticVerdict>> {
  const saved = await loadSemanticReport(path);
  if (saved.draft_sha256 !== draftHash) return new Map();
  return new Map(saved.skeleton.map((entry) => [entry.id, entry]));
}

async function auditDraft(directory: string, draft: string, path: string, apply?: SemanticVerdict[], writing_mode?: WritingMode) {
  const sources = await loadDraftSources(directory);
  const draft_sha256 = textHash(draft);
  const priorReport = await loadSemanticReport(path).catch((error: unknown) => {
    if (error instanceof SyntaxError) {
      return { draft_sha256: undefined as string | undefined, skeleton: [] as SemanticVerdict[] };
    }
    throw error;
  });
  const previous = priorReport.draft_sha256 === draft_sha256
    ? new Map(priorReport.skeleton.map((entry) => [entry.id, entry]))
    : new Map<string, SemanticVerdict>();
  const priorById = new Map(priorReport.skeleton.map((entry) => [entry.id, entry]));
  const pending = new Map<string, SemanticVerdict>();
  for (const verdict of apply ?? []) {
    if (pending.has(verdict.id)) throw new Error(`Duplicate semantic verdict ID ${verdict.id}.`);
    pending.set(verdict.id, verdict);
  }
  const semantic = { supported: 0, partial: 0, unsupported: 0, pending: 0 };
  let semantic_invalidated = 0;
  const issues: DraftIssue[] = [];
  const sentences = [];
  const semantic_skeleton = [];
  const severities: Partial<Record<IssueCode, IssueSeverity>> = writing_mode ? WRITING_SEVERITIES : SEVERITIES;
  const paragraphs = new Map<number, { first?: DraftSentence; hasCard: boolean }>();
  const cachedPages = new Map<string, ReturnType<typeof loadCorpusPages>>();
  const locatedCards = new Map<string, boolean>();
  const pagesFor = (item: CorpusEntry) => {
    let pages = cachedPages.get(item.item_key);
    if (!pages) {
      pages = loadCorpusPages(directory, item);
      cachedPages.set(item.item_key, pages);
    }
    return pages;
  };

  // Soft line breaks inside a paragraph are not sentence boundaries (CommonMark).
  // #16: HTML comments are ignored on every verify path, including the default audit.
  const segmentation = { ignoreComments: true, joinWrappedLines: true };
  let marker_count = 0;
  let singleSourceCount = 0;
  let metaSection = false;
  let priorSentenceCited = false;
  let priorParagraphStart: number | undefined;
  for (const sentence of segmentDraft(draft, segmentation)) {
    const firstIssue = issues.length;
    const itemKeys = new Set<string>();
    const cardIds = new Set<string>();
    const quotes = new Set<string>();
    const tiers = new Set<string>();
    const add = (
      code: IssueCode, message: string, marker?: DraftMarker, card_id?: string, item_key?: string,
      severity?: IssueSeverity,
    ) => {
      const { line, column } = marker ?? sentence;
      issues.push({
        code, severity: severity ?? severities[code]!, line, column, sentence: sentence.text,
        marker: marker?.text ?? null, card_id: card_id ?? null, item_key: item_key ?? null, message,
      });
    };

    // Inheritance only applies to the next sentence in the same paragraph (#18).
    if (priorParagraphStart !== undefined && sentence.paragraph_start !== priorParagraphStart) {
      priorSentenceCited = false;
    }
    priorParagraphStart = sentence.paragraph_start;

    const headingText = /^(?: {0,3}#{1,6}[ \t]*)(.+?)\s*$/u.exec(sentence.text)?.[1];
    if (headingText && !sentence.prose.trim()) {
      metaSection = META_SECTION.test(headingText);
      priorSentenceCited = false;
    }

    const deliberateUncited = sentence.markers.some((marker) =>
      marker.references.some((reference) => reference.kind === 'no_citation'));
    const countableMarkers = sentence.markers.filter((marker) =>
      !marker.references.every((reference) => reference.kind === 'no_citation'));
    marker_count += countableMarkers.length;
    const itemOnlyFulltext = new Map<string, DraftMarker>();
    for (const marker of countableMarkers) {
      for (const reference of marker.references) {
        if (reference.kind === 'no_citation') continue;
        const result = resolveDraftReference(reference, sources);
        if ('code' in result) {
          const { card } = result;
          const messages = {
            fabricated_key: `Invalid citation reference "${reference.key}".`,
            unknown_card: `Evidence card "${reference.key}" does not exist.`,
            unknown_item: reference.kind === 'pmid'
              ? `PMID ${reference.key} is outside the current corpus.`
              : reference.kind === 'doi'
                ? `DOI ${reference.key} is outside the current corpus.`
                : `Item "${card?.item_key ?? reference.key}" is outside the current corpus.`,
          };
          add(result.code, messages[result.code], marker,
            card?.card_id ?? (reference.kind === 'card' ? reference.key : undefined),
            card?.item_key ?? (reference.kind === 'item' ? reference.key : undefined));
          continue;
        }
        const { item, card } = result;
        itemKeys.add(item.item_key);
        if (!card) {
          if (!writing_mode && item.text_status === 'abstract_only' && item.abstract_text && await pagesFor(item)) {
            quotes.add(item.abstract_text);
            tiers.add('abstract');
          } else if (!writing_mode && item.text_status === 'full_text') {
            itemOnlyFulltext.set(item.item_key, marker);
          }
          continue;
        }
        itemOnlyFulltext.delete(item.item_key);

        cardIds.add(card.card_id);
        const cardIssue = (code: IssueCode, message: string) => add(code, message, marker, card.card_id, card.item_key);
        const stale = item.content_sha256 !== card.content_sha256
          || (item.text_status === 'abstract_only' ? null : item.attachment_key) !== card.attachment_key;
        if (stale) cardIssue('stale_hash', 'The card was saved against a different corpus source or content hash.');
        if (reference.locator && !matchesPage(reference.locator, card)) {
          cardIssue('page_mismatch', `Locator "${reference.locator}" does not match an exact card page (label ${card.page_label ?? 'unavailable'}, physical page ${card.page ?? 'unavailable'}).`);
        }
        if (!locatedCards.has(card.card_id)) {
          const pages = await pagesFor(item);
          locatedCards.set(card.card_id, !!pages && locateQuote(pages, card.quote).found);
        }
        if (!locatedCards.get(card.card_id)) {
          cardIssue('quote_not_found', 'The quote could not be located in the current cached text.');
        } else if (!stale) {
          quotes.add(card.quote);
          tiers.add(card.support_tier);
          // #24: feed the surrounding paragraph as semantic context when the stored quote is short.
          if (!SENTENCE_END.test(card.quote.trim())) {
            const pages = await pagesFor(item);
            const page = pages?.find((entry) => entry.page === card.page);
            const range = page?.paragraphs.find((entry) => entry.index === card.paragraph);
            if (page && range) {
              const context = page.text.slice(range.char_start, range.char_end).trim();
              if (context && context !== card.quote) quotes.add(context);
              add(
                'quote_span_too_short',
                `Evidence card ${card.card_id} quote ends mid-span; paragraph context was added for semantic review.`,
                marker, card.card_id, card.item_key,
              );
            }
          }
        }
      }
    }
    for (const [item_key, marker] of itemOnlyFulltext) {
      // Item-level cites of full-text corpus entries cannot be audited without a card.
      add(
        'fulltext_item_without_card',
        `Full-text item "${item_key}" was cited without an evidence card, so quotes cannot be audited. Use [@EC-…] instead of [@item:${item_key}].`,
        marker,
        undefined,
        item_key,
      );
      const item = sources.items.get(item_key);
      if (item?.abstract_text) {
        quotes.add(item.abstract_text);
        tiers.add('abstract');
      }
    }

    const measures = quantities(sentence.prose);
    const claim_like = measures.size > 0 || CLAIM_WORDS.test(sentence.prose.toLowerCase());
    const lacksCitation = writing_mode ? !tiers.size : !countableMarkers.length;
    if (claim_like && lacksCitation && !deliberateUncited) {
      // #18: meta/limitations sections and continuation after a cited claim → info, not error.
      const downgrade = metaSection || priorSentenceCited;
      add(
        'uncited_claim',
        writing_mode
          ? 'This claim-like sentence needs a verified evidence card.'
          : downgrade
            ? (metaSection
              ? 'Claim-like sentence in a meta/limitations/methods section has no citation marker.'
              : 'Claim-like continuation after a cited sentence has no citation marker.')
            : 'This claim-like sentence has no citation marker.',
        undefined, undefined, undefined,
        downgrade ? 'info' : undefined,
      );
    } else if (measures.size && itemKeys.size) {
      const cited = new Set([...quotes].flatMap((quote) => [...quantities(quote).keys()]));
      const missing = [...measures].filter(([key]) => !cited.has(key)).map(([, display]) => display);
      if (missing.length) add('number_mismatch', `Quantities missing from the cited quotes: ${[...new Set(missing)].join(', ')}.`);
    }
    if (tiers.size === 1 && tiers.has('abstract')) {
      add('abstract_only_support', 'This sentence is supported only by abstracts.');
      if (writing_mode && !sentence.prose.includes(ABSTRACT_ONLY_LABEL)) {
        add('missing_abstract_only_label', `Add ${ABSTRACT_ONLY_LABEL} to this sentence.`);
      }
    }
    if (writing_mode) {
      const paragraph = paragraphs.get(sentence.paragraph_start) ?? { hasCard: false };
      if (/[\p{L}\p{N}]/u.test(sentence.prose)) paragraph.first ??= sentence;
      paragraph.hasCard ||= tiers.size > 0 || deliberateUncited;
      paragraphs.set(sentence.paragraph_start, paragraph);
    }
    if (itemKeys.size === 1 && sentence.prose) {
      singleSourceCount++;
    }
    if (writing_mode ? tiers.size > 0 : countableMarkers.length > 0 || claim_like) {
      const id = `S-${sentence.line}-${sentence.column}`;
      const currentQuotes = [...quotes];
      const sentence_sha256 = textHash(sentence.text);
      const quotes_sha256 = textHash(JSON.stringify(currentQuotes));
      const matches = (entry: SemanticVerdict) =>
        entry.sentence_sha256 === sentence_sha256 && entry.quotes_sha256 === quotes_sha256;
      const submitted = pending.get(id);
      if (submitted && !matches(submitted)) throw new Error(`Semantic verdict ${id} does not match the current sentence or quotes hash.`);
      pending.delete(id);
      const saved = previous.get(id);
      const prior = priorById.get(id);
      const decision = submitted ?? (saved && matches(saved) ? saved : undefined);
      const verdict = decision?.verdict ?? null;
      // #27 顺带: locator/prose edits change sentence_sha256 and drop prior verdicts to pending.
      if (prior?.verdict && !decision) {
        semantic_invalidated++;
      }
      semantic[verdict ?? 'pending']++;
      if (decision?.verdict === 'unsupported') add('semantic_unsupported', decision.rationale);
      if (decision?.verdict === 'partial') {
        // #24: distinguish truncated quote spans from claims that exceed the evidence.
        const truncated = currentQuotes.some((quote) => !SENTENCE_END.test(quote.trim()));
        if (truncated) add('quote_span_too_short', decision.rationale);
        else add('claim_exceeds_evidence', decision.rationale);
      }
      semantic_skeleton.push({
        id, line: sentence.line, column: sentence.column, sentence: sentence.text, quotes: currentQuotes,
        sentence_sha256, quotes_sha256, verdict, rationale: decision?.rationale ?? null,
        ...(prior?.verdict && !decision ? {
          previous_verdict: prior.verdict,
          previous_rationale: prior.rationale ?? null,
          previous_sentence_sha256: prior.sentence_sha256,
        } : {}),
      });
    }
    if (/[\p{L}\p{N}]/u.test(sentence.prose)) {
      priorSentenceCited = countableMarkers.length > 0 || tiers.size > 0 || deliberateUncited;
    }
    sentences.push({
      sentence: sentence.text, line: sentence.line, column: sentence.column, claim_like,
      markers: sentence.markers.map((marker) => marker.text), card_ids: [...cardIds], item_keys: [...itemKeys],
      issue_codes: [...new Set(issues.slice(firstIssue).map((issue) => issue.code))],
    });
  }
  for (const { first, hasCard } of paragraphs.values()) {
    if (!first || hasCard) continue;
    issues.push({
      code: 'uncited_paragraph', severity: WRITING_SEVERITIES.uncited_paragraph,
      line: first.line, column: first.column, sentence: first.text,
      marker: null, card_id: null, item_key: null,
      message: 'This paragraph has no verified evidence card. Cite its substantive claims or confirm it only states an author aim, hypothesis, or transition.',
    });
  }
  // #33: one summary instead of one info row per single-source sentence.
  if (singleSourceCount) {
    issues.push({
      code: 'single_source',
      severity: severities.single_source!,
      line: 1, column: 1, sentence: '',
      marker: null, card_id: null, item_key: null,
      message: `${singleSourceCount} sentence(s) are single-source (all resolved citations come from one item).`,
    });
  }
  if (marker_count === 0) {
    // Prefer one actionable diagnostic over dozens of uncited_claim false alarms.
    const kept = issues.filter((issue) => issue.code !== 'uncited_claim' && issue.code !== 'uncited_paragraph');
    issues.length = 0;
    issues.push({
      code: 'no_markers_found', severity: severities.no_markers_found!,
      line: 1, column: 1, sentence: '', marker: null, card_id: null, item_key: null,
      message: 'No citation markers found. Expected [@EC-…], [@item:KEY], inline PMID <digits>, or doi:10.… / https://doi.org/10.….',
    }, ...kept);
  }
  if (pending.size) throw new Error(`Unknown semantic verdict ID(s): ${[...pending.keys()].join(', ')}.`);
  const summary = {
    sentence_count: sentences.length,
    marker_count,
    semantic,
    errors: 0, warnings: 0, infos: 0,
    by_code: Object.fromEntries(Object.keys(severities).map((code) => [code, 0])) as Partial<Record<IssueCode, number>>,
  };
  for (const issue of issues) {
    summary.by_code[issue.code] = (summary.by_code[issue.code] ?? 0) + 1;
    if (issue.severity === 'error') summary.errors++;
    else if (issue.severity === 'warning') summary.warnings++;
    else summary.infos++;
  }
  const fulltextWithoutCard = (summary.by_code.fulltext_item_without_card ?? 0) > 0;
  return {
    schema_version: '1.0' as const, draft_sha256, ok: summary.errors === 0, summary, issues, sentences, semantic_skeleton,
    semantic_invalidated,
    fulltext_audit_applied: !fulltextWithoutCard,
    fulltext_audit_skipped_reason: fulltextWithoutCard
      ? 'fulltext_item_without_card: cite [@EC-…] evidence cards for full-text corpus items'
      : null,
    ...(writing_mode && { writing_mode }),
  };
}

export async function verifyReviewDraft(directory: string, draft: string, writeReport = false, applySemantic?: SemanticVerdict[], writingMode?: WritingMode) {
  const report_path = join(directory, 'verification.json');
  const verdicts = applySemantic === undefined ? undefined : semanticApplySchema.parse(applySemantic);
  if (!writeReport && !verdicts) return auditDraft(directory, draft, report_path, undefined, writingMode);
  return withReviewWrite(directory, async () => {
    const report = await auditDraft(directory, draft, report_path, verdicts, writingMode);
    await writeReviewFile(report_path, JSON.stringify(report, null, 2) + '\n');
    return { ...report, report_path };
  });
}
