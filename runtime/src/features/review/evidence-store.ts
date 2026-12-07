import { join } from 'node:path';
import { z } from 'zod';
import { CJK_CHARACTERS } from '../search/tokenize.js';
import { detectReviewLanguage, loadReviewCorpus } from './corpus.js';
import { loadCorpusPages } from './corpus-text.js';
import { reviewPageLocation } from './passages.js';
import { loadReviewProject, readReviewFile, textHash, withReviewWrite, writeReviewFile } from './project.js';
import { attachmentKeySchema, claimTypeSchema, createdBySchema, evidenceCardSchema, reviewLanguageSchema, type CorpusEntry, type EvidenceCard, type PdfPage } from './schemas.js';
import { locateQuote, normalizeForMatch } from './text-layer.js';

export const evidenceDraftSchema = z.object({
  item_key: attachmentKeySchema,
  quote: z.string().max(4_000),
  claim: z.string().max(4_000).regex(/\S/),
  claim_type: claimTypeSchema,
  attachment_key: attachmentKeySchema.optional(),
  section: z.string().max(300).optional(),
  lang: reviewLanguageSchema.optional(),
  created_by: createdBySchema.optional(),
}).strict();

type EvidenceDraft = z.infer<typeof evidenceDraftSchema>;
const CJK_GLYPH = new RegExp(`[${CJK_CHARACTERS}]`, 'gu');

function evidenceIdentity(itemKey: string, quoteHash: string, claim: string): string {
  return JSON.stringify([itemKey, quoteHash, claim.trim()]);
}

export function isActiveEvidenceCard(card: EvidenceCard): boolean {
  return !card.deleted_at;
}

export async function readEvidence(directory: string) {
  const raw = await readReviewFile(join(directory, 'evidence.jsonl')) ?? '';
  const cards: EvidenceCard[] = [];
  const ids = new Set<string>();
  const highWater = new Map<string, number>();
  const corrupt_lines: number[] = [];
  for (const [index, line] of raw.split('\n').entries()) {
    if (!line.trim()) continue;
    // Reserve recognizable IDs even on damaged lines, while keeping those lines
    // available for inspection. Broken JSON must never disappear during an append.
    const id = /"card_id"\s*:\s*"EC-([A-Z0-9]+)-(\d{4})"/u.exec(line);
    if (id) highWater.set(id[1]!, Math.max(highWater.get(id[1]!) ?? 0, Number(id[2])));
    try {
      const parsed = evidenceCardSchema.safeParse(JSON.parse(line));
      if (parsed.success && !ids.has(parsed.data.card_id)) {
        ids.add(parsed.data.card_id);
        const sequence = Number(parsed.data.card_id.slice(-4));
        highWater.set(parsed.data.item_key, Math.max(highWater.get(parsed.data.item_key) ?? 0, sequence));
        cards.push(parsed.data);
        continue;
      }
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
    }
    corrupt_lines.push(index + 1);
  }
  return { raw, cards, highWater, corrupt_lines };
}

async function persistEvidenceCards(
  directory: string,
  store: Awaited<ReturnType<typeof readEvidence>>,
  cards: EvidenceCard[],
) {
  const byId = new Map(cards.map((card) => [card.card_id, card]));
  const written = new Set<string>();
  const lines: string[] = [];
  const corrupt = new Set(store.corrupt_lines);
  for (const [index, line] of store.raw.split('\n').entries()) {
    if (!line.trim()) continue;
    if (corrupt.has(index + 1)) {
      lines.push(line);
      continue;
    }
    let cardId: string | undefined;
    try {
      const parsed = JSON.parse(line) as { card_id?: unknown };
      if (typeof parsed.card_id === 'string') cardId = parsed.card_id;
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
    }
    if (cardId && byId.has(cardId)) {
      if (!written.has(cardId)) {
        lines.push(JSON.stringify(byId.get(cardId)));
        written.add(cardId);
      }
      continue;
    }
    lines.push(line);
  }
  for (const card of cards) {
    if (!written.has(card.card_id)) lines.push(JSON.stringify(card));
  }
  await writeReviewFile(join(directory, 'evidence.jsonl'), `${lines.join('\n')}\n`);
}

interface VerifiedEvidenceSource {
  attachment_key: string | null;
  content_sha256: string;
  text_source: 'pdf_bytes' | 'abstract';
  page?: number;
}

export function evidenceSourceProblem(entry: CorpusEntry, verifiedSource?: VerifiedEvidenceSource, draftAttachment?: string) {
  if (entry.text_status === 'no_text') return 'item_has_no_text';
  const attachment = entry.text_status === 'abstract_only' ? null : entry.attachment_key;
  if ((verifiedSource && verifiedSource.attachment_key !== attachment) || (draftAttachment && draftAttachment !== attachment)) {
    return 'attachment_does_not_match_corpus_source';
  }
  if (verifiedSource && (verifiedSource.content_sha256 !== entry.content_sha256
      || verifiedSource.text_source !== (entry.text_status === 'abstract_only' ? 'abstract' : entry.text_source))) {
    return 'content_does_not_match_corpus_source';
  }
}

export function meetsEvidenceQuoteMinimum(normalizedQuote: string) {
  return Array.from(normalizedQuote).length >= 20 || (normalizedQuote.match(CJK_GLYPH)?.length ?? 0) >= 10;
}

export async function addReviewEvidence(
  directory: string, drafts: EvidenceDraft[], verifiedSources?: readonly VerifiedEvidenceSource[],
) {
  return withReviewWrite(directory, async () => {
    const project = await loadReviewProject(directory);
    const corpus = await loadReviewCorpus(directory, project);
    const entries = new Map(corpus.entries.map((entry) => [entry.item_key, entry]));
    const store = await readEvidence(directory);
    const known = new Map(store.cards.filter(isActiveEvidenceCard)
      .map((card) => [evidenceIdentity(card.item_key, card.quote_norm_sha256, card.claim), card]));
    const newCards: EvidenceCard[] = [];
    const pagesByItem = new Map<string, PdfPage[] | undefined>();
    const results = [];
    for (const [index, draft] of drafts.entries()) {
      const verifiedSource = verifiedSources?.[index];
      const item_key = draft.item_key;
      const reject = (reason: string) => ({ item_key, status: 'rejected' as const, reason });
      const entry = entries.get(item_key);
      if (!entry) {
        results.push(reject('item_not_in_corpus'));
        continue;
      }
      const sourceProblem = evidenceSourceProblem(entry, verifiedSource, draft.attachment_key);
      if (sourceProblem) {
        results.push(reject(sourceProblem));
        continue;
      }
      const attachment_key = entry.text_status === 'abstract_only' ? null : entry.attachment_key;
      const normalizedQuote = normalizeForMatch(draft.quote);
      if (!meetsEvidenceQuoteMinimum(normalizedQuote)) {
        results.push(reject('quote_too_short'));
        continue;
      }
      if (!pagesByItem.has(item_key)) pagesByItem.set(item_key, await loadCorpusPages(directory, entry));
      const pages = pagesByItem.get(item_key);
      if (!pages || !entry.content_sha256) {
        results.push(reject('text_cache_missing_or_invalid_rebuild_corpus'));
        continue;
      }
      const located = locateQuote(pages, draft.quote, {
        detectAmbiguity: true, includeUnscoredCandidates: true, onlyPage: verifiedSource?.page,
      });
      const totalChars = pages[0]?.text.length ?? 0;
      if (!located.found) {
        results.push({
          ...reject(located.reason === 'no_text' ? 'item_has_no_text' : 'quote_not_found'),
          candidates: located.candidates.map((candidate) => ({
            ...reviewPageLocation(entry, candidate, totalChars),
            snippet: candidate.text.slice(0, 320),
            score: candidate.score,
          })),
        });
        continue;
      }
      if (verifiedSource && located.ambiguous_location) {
        results.push(reject('ambiguous_location_in_corpus'));
        continue;
      }
      const quote_norm_sha256 = textHash(normalizedQuote);
      const identity = evidenceIdentity(item_key, quote_norm_sha256, draft.claim);
      const existing = known.get(identity);
      if (existing) {
        if (verifiedSource && (existing.content_sha256 !== verifiedSource.content_sha256
            || existing.attachment_key !== verifiedSource.attachment_key)) {
          results.push({ ...reject('stale_duplicate'), card_id: existing.card_id });
          continue;
        }
        if (verifiedSource?.page !== undefined && existing.page !== verifiedSource.page) {
          results.push({ ...reject('duplicate_location_differs'), card_id: existing.card_id });
          continue;
        }
        results.push({ item_key, status: 'duplicate' as const, card_id: existing.card_id });
        continue;
      }
      const sequence = (store.highWater.get(item_key) ?? 0) + 1;
      if (sequence > 9999) {
        results.push(reject('item_card_id_limit_reached'));
        continue;
      }
      const card_id = `EC-${item_key}-${String(sequence).padStart(4, '0')}`;
      const location = reviewPageLocation(entry, located, totalChars);
      const card = evidenceCardSchema.parse({
        schema_version: '1.0', card_id, item_key, attachment_key, content_sha256: entry.content_sha256,
        quote: draft.quote, quote_norm_sha256, char_start: located.char_start, char_end: located.char_end,
        ...location, ambiguous_location: located.ambiguous_location,
        section: draft.section ?? '', claim: draft.claim.trim(), claim_type: draft.claim_type,
        support_tier: entry.text_status === 'abstract_only' ? 'abstract' : 'full_text',
        lang: draft.lang ?? detectReviewLanguage(draft.quote, entry.lang),
        created_at: new Date().toISOString(), created_by: draft.created_by ?? 'agent',
      });
      newCards.push(card);
      store.highWater.set(item_key, sequence);
      known.set(identity, card);
      results.push({ item_key, card_id, status: 'accepted' as const, ...location, ambiguous_location: located.ambiguous_location });
    }
    if (newCards.length) {
      const separator = store.raw && !store.raw.endsWith('\n') ? '\n' : '';
      const appended = newCards.map((card) => JSON.stringify(card)).join('\n');
      await writeReviewFile(join(directory, 'evidence.jsonl'), store.raw + separator + appended + '\n');
    }
    return { results, ...corruptionReport(store.corrupt_lines) };
  });
}

function corruptionReport(lines: number[]) {
  return { corrupt_lines: lines.slice(0, 50), corrupt_line_count: lines.length };
}

export const evidenceUpdateSchema = z.object({
  card_id: z.string().regex(/^EC-[A-Z0-9]+-\d{4}$/),
  claim: z.string().max(4_000).regex(/\S/).optional(),
  claim_type: claimTypeSchema.optional(),
  section: z.string().max(300).optional(),
}).strict().refine((patch) => patch.claim !== undefined || patch.claim_type !== undefined || patch.section !== undefined, {
  message: 'Provide at least one of claim, claim_type, or section',
});

type EvidenceUpdate = z.infer<typeof evidenceUpdateSchema>;

export async function updateReviewEvidence(directory: string, patches: EvidenceUpdate[]) {
  return withReviewWrite(directory, async () => {
    await loadReviewProject(directory);
    const store = await readEvidence(directory);
    const cards = store.cards.map((card) => ({ ...card }));
    const byId = new Map(cards.map((card) => [card.card_id, card]));
    const activeIdentity = new Map(cards.filter(isActiveEvidenceCard)
      .map((card) => [evidenceIdentity(card.item_key, card.quote_norm_sha256, card.claim), card.card_id]));
    const now = new Date().toISOString();
    const results = [];
    for (const patch of patches) {
      const card = byId.get(patch.card_id);
      if (!card) {
        results.push({ card_id: patch.card_id, status: 'rejected' as const, reason: 'unknown_card' });
        continue;
      }
      if (!isActiveEvidenceCard(card)) {
        results.push({ card_id: patch.card_id, status: 'rejected' as const, reason: 'card_deleted' });
        continue;
      }
      const nextClaim = patch.claim?.trim() ?? card.claim;
      const nextType = patch.claim_type ?? card.claim_type;
      const nextSection = patch.section !== undefined ? patch.section : card.section;
      if (nextClaim === card.claim && nextType === card.claim_type && nextSection === card.section) {
        results.push({ card_id: patch.card_id, status: 'unchanged' as const, card });
        continue;
      }
      const nextIdentity = evidenceIdentity(card.item_key, card.quote_norm_sha256, nextClaim);
      const clash = activeIdentity.get(nextIdentity);
      if (clash && clash !== card.card_id) {
        results.push({ card_id: patch.card_id, status: 'rejected' as const, reason: 'duplicate_claim', conflict_card_id: clash });
        continue;
      }
      activeIdentity.delete(evidenceIdentity(card.item_key, card.quote_norm_sha256, card.claim));
      card.claim = nextClaim;
      card.claim_type = nextType;
      card.section = nextSection;
      card.updated_at = now;
      activeIdentity.set(nextIdentity, card.card_id);
      results.push({
        card_id: patch.card_id, status: 'updated' as const, card,
        // Quote and quote hash stay frozen; callers cannot rewrite them through update (#44).
        quote_unchanged: true, quote_norm_sha256: card.quote_norm_sha256,
      });
    }
    if (results.some((row) => row.status === 'updated')) {
      await persistEvidenceCards(directory, store, cards);
    }
    return { results, ...corruptionReport(store.corrupt_lines) };
  });
}

export async function removeReviewEvidence(directory: string, cardIds: string[]) {
  return withReviewWrite(directory, async () => {
    await loadReviewProject(directory);
    const store = await readEvidence(directory);
    const cards = store.cards.map((card) => ({ ...card }));
    const byId = new Map(cards.map((card) => [card.card_id, card]));
    const now = new Date().toISOString();
    const results = [];
    for (const card_id of cardIds) {
      const card = byId.get(card_id);
      if (!card) {
        results.push({ card_id, status: 'rejected' as const, reason: 'unknown_card' });
        continue;
      }
      if (!isActiveEvidenceCard(card)) {
        results.push({ card_id, status: 'already_deleted' as const, deleted_at: card.deleted_at });
        continue;
      }
      card.deleted_at = now;
      card.updated_at = now;
      results.push({ card_id, status: 'deleted' as const, deleted_at: now, tombstone: true });
    }
    if (results.some((row) => row.status === 'deleted')) {
      await persistEvidenceCards(directory, store, cards);
    }
    return { results, ...corruptionReport(store.corrupt_lines) };
  });
}

interface EvidenceFilters {
  item_keys?: string[];
  claim_type?: EvidenceCard['claim_type'];
  support_tier?: EvidenceCard['support_tier'];
  query?: string;
  format?: 'json' | 'markdown' | 'csv';
  limit?: number;
  offset?: number;
  include_deleted?: boolean;
}

const COLUMNS = ['card_id', 'item_key', 'claim_type', 'support_tier', 'page', 'page_label', 'page_source', 'paragraph', 'claim', 'quote'] as const;

function evidenceTable(cards: EvidenceCard[], format: 'markdown' | 'csv'): string {
  const rows = [COLUMNS, ...cards.map((card) => COLUMNS.map((column) => String(card[column] ?? '')))];
  if (format === 'csv') return rows.map((row) => row.map((cell) => `"${cell.replaceAll('"', '""')}"`).join(',')).join('\r\n');
  const markdown = rows.map((row) => `| ${row.map((cell) => cell.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
    .replaceAll('\\', '\\\\').replaceAll('|', '\\|').replace(/\r\n?|\n/gu, '<br>')).join(' | ')} |`);
  markdown.splice(1, 0, `| ${COLUMNS.map(() => '---').join(' | ')} |`);
  return markdown.join('\n');
}

export async function listReviewEvidence(directory: string, filters: EvidenceFilters = {}) {
  await loadReviewProject(directory);
  const store = await readEvidence(directory);
  const keys = filters.item_keys ? new Set(filters.item_keys) : undefined;
  const query = filters.query?.normalize('NFKC').trim().toLowerCase();
  const matched = store.cards.filter((card) => (filters.include_deleted || isActiveEvidenceCard(card))
    && (!keys || keys.has(card.item_key))
    && (!filters.claim_type || card.claim_type === filters.claim_type)
    && (!filters.support_tier || card.support_tier === filters.support_tier)
    && (!query || card.claim.normalize('NFKC').toLowerCase().includes(query)));
  const offset = filters.offset ?? 0;
  const cards = matched.slice(offset, offset + (filters.limit ?? 50));
  const deleted_count = store.cards.filter((card) => !isActiveEvidenceCard(card)).length;
  return {
    cards, total: matched.length, offset, deleted_count,
    ...corruptionReport(store.corrupt_lines),
    ...(filters.format && filters.format !== 'json' ? { format: filters.format, table: evidenceTable(cards, filters.format) } : {}),
  };
}
