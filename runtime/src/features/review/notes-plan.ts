import { createHash, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { z } from 'zod';
import type { LibraryRef } from '../../api/web-client.js';
import type { ToolContext } from '../../registry/registry.js';
import { isActiveEvidenceCard, readEvidence } from './evidence-store.js';
import { loadReviewProject, readReviewFile, textHash, writeReviewFile } from './project.js';
import { attachmentKeySchema, reviewLibrarySchema, reviewSlugSchema, type EvidenceCard } from './schemas.js';
import { itemData, itemKey, itemVersion, literatureItem, zoteroPages } from './zotero-items.js';

const PLAN_TYPE = 'zotero-review-notes';
export const reviewNotesHashSchema = z.string().regex(/^sha256:[0-9a-f]{64}$/u);
const actionSchema = z.object({
  item_key: attachmentKeySchema,
  note_key: attachmentKeySchema,
  expected_version: z.number().int().positive().nullable(),
  decision: z.enum(['create', 'update', 'unchanged', 'conflict']),
  reason: z.string().optional(),
  card_ids: z.array(z.string()).min(1),
  note_html: z.string().min(1),
}).strict();
const planSchema = z.object({
  schema_version: z.literal('1.0'),
  plan_type: z.literal(PLAN_TYPE),
  slug: reviewSlugSchema,
  library: reviewLibrarySchema,
  evidence_sha256: z.string().regex(/^[0-9a-f]{64}$/u),
  actions: z.array(actionSchema),
}).strict();
type NotesAction = z.infer<typeof actionSchema>;
type NotesPlan = z.infer<typeof planSchema>;
type NotesContext = Pick<ToolContext, 'web' | 'capabilities'>;

function planHash(plan: NotesPlan) {
  return `sha256:${textHash(JSON.stringify(planSchema.parse(plan)))}`;
}

export function escapeNoteText(text: string) {
  return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
    .replace(/\r\n?|\n/gu, '<br>');
}

function noteMarker(slug: string, itemKey: string) {
  return `[AI4S-Evidence-Note:v1:${slug}:${itemKey}]`;
}

export function createNoteKey(marker: string) {
  // Version 0 + the same key make a create safe even across clients, or
  // when Zotero committed a request but the response never reached us.
  const alphabet = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
  const digest = createHash('sha256').update(marker).digest();
  return [...digest.subarray(0, 8)].map((byte) => alphabet[byte % alphabet.length]).join('');
}

function noteHtml(slug: string, itemKey: string, cards: EvidenceCard[]) {
  return [
    `<h1>AI4S-Evidence: ${slug}</h1>`,
    `<p>${noteMarker(slug, itemKey)}</p>`,
    ...cards.flatMap((card) => {
      const locator = card.page_label ?? card.page;
      const page = locator === null ? 'unavailable' : `${locator}${card.page_source === 'approximate' ? ' (approximate)' : ''}`;
      return [
        `<h2>[AI4S-Evidence-Card:v1:${card.card_id}]</h2>`,
        `<p><strong>Page:</strong> ${escapeNoteText(page)}</p>`,
        `<p><strong>Quote:</strong> ${escapeNoteText(card.quote)}</p>`,
        `<p><strong>Claim:</strong> ${escapeNoteText(card.claim)}</p>`,
      ];
    }),
  ].join('\n');
}

export function normalizeNote(html: string, preserveInlineWhitespace = false) {
  const content = html.trim().replace(/^<div data-schema-version=["']\d+["']>\s*([\s\S]*)\s*<\/div>$/u, '$1')
    .replace(/<br\s*\/>/giu, '<br>').trim();
  return preserveInlineWhitespace
    ? content.replace(/(<\/(?:p|h[1-6]|div)>)\s+(?=<(?:p|h[1-6]|div)\b)/giu, '$1')
    : content.replace(/>\s+</gu, '><');
}

class NoteConflict extends Error {}

async function findManagedNote(web: NotesContext['web'], library: LibraryRef, slug: string, parentKey: string) {
  const parent = await web.getItem(library, parentKey).catch((error: unknown) => {
    if ((error as { status?: number } | undefined)?.status === 404) return undefined;
    throw error;
  });
  if (!literatureItem(parent)) throw new NoteConflict('The parent item is missing, trashed, or not a literature item.');
  const marker = noteMarker(slug, parentKey);
  let found: { key: string; version: number; html: string } | undefined;
  for await (const child of zoteroPages((page) => web.getItemChildren(library, parentKey, {
    ...page, itemType: 'note', includeTrashed: true,
  }))) {
    const { itemType, parentItem, note, deleted } = itemData(child);
    if (itemType !== 'note' || parentItem !== parentKey || typeof note !== 'string') continue;
    // Zotero note editors can strip comments and custom attributes. Match a
    // standalone text marker, never a note title or text quoted within a card.
    const markers = normalizeNote(note).matchAll(/<p(?:\s[^>]*)?>\s*(\[AI4S-Evidence-Note:v1:[a-z0-9-]+:[A-Z0-9]+\])\s*<\/p>/gu);
    if (!Array.from(markers).some((match) => match[1] === marker)) continue;
    if (deleted) throw new NoteConflict('A matching evidence note is in the Zotero trash.');
    if (found) throw new NoteConflict('Multiple notes carry the same review marker.');
    const version = itemVersion(child);
    if (!version) throw new NoteConflict('The matching note has no usable Zotero version.');
    found = { key: itemKey(child), version, html: note };
  }
  return found;
}

async function previewNotes(ctx: NotesContext, plan: Omit<NotesPlan, 'actions'>, cards: EvidenceCard[]) {
  const byItem = new Map<string, EvidenceCard[]>();
  for (const card of cards) {
    const group = byItem.get(card.item_key) ?? [];
    group.push(card);
    byItem.set(card.item_key, group);
  }
  const actions: NotesAction[] = [];
  for (const key of [...byItem.keys()].sort()) {
    const group = byItem.get(key)!.sort((a, b) => a.card_id.localeCompare(b.card_id, 'en'));
    const note_html = noteHtml(plan.slug, key, group);
    const base = {
      item_key: key, card_ids: group.map((card) => card.card_id), note_html,
      note_key: createNoteKey(noteMarker(plan.slug, key)), expected_version: null,
    };
    try {
      const note = await findManagedNote(ctx.web, plan.library, plan.slug, key);
      if (!note) actions.push({ ...base, decision: 'create' });
      else actions.push({
        ...base, note_key: note.key, expected_version: note.version,
        decision: normalizeNote(note.html) === normalizeNote(note_html) ? 'unchanged' : 'update',
      });
    } catch (error) {
      if (!(error instanceof NoteConflict)) throw error;
      actions.push({ ...base, decision: 'conflict', reason: error.message });
    }
  }
  return { ...plan, actions };
}

type NoteOutcome = 'created' | 'updated' | 'unchanged' | 'conflict' | 'failed' | 'pending';
interface NoteResult {
  item_key: string;
  note_key: string;
  outcome: NoteOutcome;
  zotero_version: number | null;
  error?: string;
}

async function applyNote(ctx: NotesContext, plan: NotesPlan, action: NotesAction, result: NoteResult): Promise<NoteResult> {
  try {
    if (action.decision === 'conflict') throw new NoteConflict(action.reason);
    const note = await findManagedNote(ctx.web, plan.library, plan.slug, action.item_key);
    if (note && normalizeNote(note.html) === normalizeNote(action.note_html)) {
      return { ...result, note_key: note.key, zotero_version: note.version, outcome: 'unchanged' };
    }
    if (action.decision === 'create') {
      if (note) throw new NoteConflict('A matching note appeared after preview.');
      const response = await ctx.web.writeItems(plan.library, [{
        key: action.note_key, version: 0, itemType: 'note', parentItem: action.item_key, note: action.note_html,
      }]);
      const failure = response.failed[0];
      if (failure) throw Object.assign(new Error(failure.message), { status: failure.code });
      const created = response.successful.find(({ index, key }) => index === 0 && key === action.note_key);
      if (!created) throw new Error('Zotero did not confirm creation of the planned note.');
      return { ...result, outcome: 'created', zotero_version: created.version ?? response.newLibraryVersion };
    }
    if (!note || note.key !== action.note_key || note.version !== action.expected_version || action.decision !== 'update') {
      throw new NoteConflict('The note changed, moved, or lost its marker after preview.');
    }
    const zotero_version = await ctx.web.patchItem(plan.library, note.key, { note: action.note_html }, note.version);
    return { ...result, outcome: 'updated', zotero_version };
  } catch (error) {
    if ((error as { status?: number } | undefined)?.status === 412) {
      return { ...result, outcome: 'conflict', error: 'Zotero rejected a stale note version or a concurrent create. Preview again if the conflict persists.' };
    }
    return {
      ...result, outcome: error instanceof NoteConflict ? 'conflict' : 'failed',
      error: String(error instanceof Error ? error.message : error).slice(0, 500),
    };
  }
}

export async function syncReviewNotes(
  directory: string,
  ctx: NotesContext,
  options: { dry_run?: boolean; confirm_plan_hash?: string },
) {
  const project = await loadReviewProject(directory);
  // The write client may be connected to the Web API even when the project
  // was originally initialized as desktop user 0.
  const library = project.library.id === 0 && ctx.capabilities.cloud
    ? { type: 'user' as const, id: ctx.capabilities.cloud.userID } : project.library;
  const store = await readEvidence(directory);
  if (store.corrupt_lines.length) throw new Error('Repair the invalid evidence.jsonl lines before syncing review notes.');
  const base = {
    schema_version: '1.0' as const, plan_type: PLAN_TYPE, slug: project.slug, library,
    evidence_sha256: textHash(store.raw),
  } as const;
  const plans = join(directory, 'zotero-notes');
  if (options.confirm_plan_hash && options.dry_run !== false) {
    throw new Error('confirm_plan_hash given but dry_run is still true; pass dry_run: false to apply');
  }
  if (options.dry_run !== false) {
    const plan = await previewNotes(ctx, base, store.cards.filter(isActiveEvidenceCard));
    const plan_hash = planHash(plan);
    const plan_path = join(plans, `${plan_hash.slice(7)}.plan.json`);
    await writeReviewFile(plan_path, JSON.stringify({ plan_hash, ...plan }, null, 2) + '\n');
    const summary = { create: 0, update: 0, unchanged: 0, conflict: 0 };
    for (const action of plan.actions) summary[action.decision]++;
    return { dry_run: true, status: summary.conflict ? 'partial' : 'preview', plan_hash, plan_path, summary, actions: plan.actions };
  }

  const plan_hash = reviewNotesHashSchema.parse(options.confirm_plan_hash);
  if (!ctx.web.canWrite) throw new Error('Saving review notes requires a Zotero write connection. Call setup_status.');
  const plan_path = join(plans, `${plan_hash.slice(7)}.plan.json`);
  const raw = await readReviewFile(plan_path);
  if (!raw) throw new Error('No review note plan for this hash. Run dry_run first and pass its plan_hash as confirm_plan_hash.');
  const { plan_hash: savedHash, ...payload } = JSON.parse(raw);
  const plan = planSchema.parse(payload);
  if (savedHash !== plan_hash || planHash(plan) !== plan_hash) throw new Error('Review note plan hash mismatch.');
  if (plan.slug !== base.slug || plan.library.id !== library.id || plan.library.type !== library.type) {
    throw new Error('The review note plan targets a different project or Zotero library.');
  }
  if (plan.evidence_sha256 !== base.evidence_sha256) throw new Error('Evidence changed since preview. Run dry_run again.');

  const receipt_path = join(plans, `${plan_hash.slice(7)}.${randomUUID()}.receipt.json`);
  const started_at = new Date().toISOString();
  const results: NoteResult[] = plan.actions.map(({ item_key, note_key, expected_version }) =>
    ({ item_key, note_key, zotero_version: expected_version, outcome: 'pending' }));
  const persist = async () => {
    const summary = { created: 0, updated: 0, unchanged: 0, conflict: 0, failed: 0, pending: 0 };
    for (const result of results) summary[result.outcome]++;
    const status = summary.pending || summary.conflict || summary.failed ? 'partial' : 'complete';
    const receipt = {
      schema_version: '1.0', receipt_type: PLAN_TYPE, plan_hash, library, slug: plan.slug, status,
      started_at, updated_at: new Date().toISOString(), summary, results,
    };
    await writeReviewFile(receipt_path, JSON.stringify(receipt, null, 2) + '\n');
    return receipt;
  };
  let receipt = await persist();
  for (const [index, action] of plan.actions.entries()) {
    results[index] = await applyNote(ctx, plan, action, results[index]!);
    receipt = await persist();
  }
  return { dry_run: false, ...receipt, receipt_path };
}
