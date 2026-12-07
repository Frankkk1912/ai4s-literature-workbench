import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { z } from 'zod';
import type { LibraryRef } from '../../api/web-client.js';
import type { ToolContext } from '../../registry/registry.js';
import { normalizeNote, reviewNotesHashSchema } from '../review/notes-plan.js';
import { readReviewFile, textHash, withReviewWrite, writeReviewFile } from '../review/project.js';
import { attachmentKeySchema, reviewLibrarySchema } from '../review/schemas.js';
import { findManagedNote, managedNoteKey, NoteConflict, renderReadingNote } from './note-html.js';
import { requireReading } from './reading.js';
import { hashSchema, revisionSchema } from './schemas.js';

const channelSchema = z.enum(['cloud_key', 'local_writer']);
const baselineSchema = z.object({
  note_key: attachmentKeySchema, normalized_html_sha256: hashSchema, rendered_html_sha256: hashSchema,
  library: reviewLibrarySchema, write_channel: channelSchema,
}).strict();
const planType = 'zotero-close-reading-notes';
const planSchema = z.object({
  schema_version: z.literal('1.0'), plan_type: z.literal(planType),
  reading_id: z.string(), revision: revisionSchema, snapshot_sha256: hashSchema,
  units_sha256: hashSchema,
  note_html_sha256: hashSchema,
  target: z.object({ library: reviewLibrarySchema, write_channel: channelSchema }).strict(),
  item_key: attachmentKeySchema, takeover: z.boolean(),
  action: z.object({
    note_key: attachmentKeySchema, decision: z.enum(['create', 'update', 'unchanged', 'conflict']),
    expected_version: revisionSchema.optional(), expected_html_sha256: hashSchema.optional(),
    note_html: z.string().optional(), reason: z.string().optional(),
  }).strict(),
}).strict();
type Plan = z.infer<typeof planSchema>;
type Action = Plan['action'];

function noteHash(html: string) {
  return textHash(normalizeNote(html, true));
}

function unitsHash(units: unknown) {
  return textHash(JSON.stringify(units));
}

function planHash(plan: Plan) {
  return `sha256:${textHash(JSON.stringify(planSchema.parse(plan)))}`;
}

export function sameLibrary(a: LibraryRef, b: LibraryRef) {
  return a.type === b.type && a.id === b.id;
}

function writeTarget(ctx: ToolContext, library: LibraryRef): Plan['target'] {
  if (!ctx.web.canWrite) throw new Error('Saving close-reading notes requires a Zotero key or Zotero 10+ local writer. Call setup_status.');
  if (ctx.web.hasKey) {
    if (library.id !== 0) return { library, write_channel: 'cloud_key' };
    if (!ctx.capabilities.cloud?.userID) throw new Error('Cannot resolve desktop library 0 to a cloud library. Call setup_status.');
    return { library: { type: 'user', id: ctx.capabilities.cloud.userID }, write_channel: 'cloud_key' };
  }
  if (library.type !== 'user' || (library.id !== 0 && !sameLibrary(library, ctx.router.defaultLibrary()))) {
    throw new Error('The local writer can write only to the desktop personal library.');
  }
  return { library: { type: 'user', id: 0 }, write_channel: 'local_writer' };
}

export async function syncReadingNote(
  directory: string, ctx: ToolContext, options: { dry_run?: boolean; confirm_plan_hash?: string; takeover?: boolean },
) {
  if (ctx.config.readOnly) throw new Error('Close-reading note sync is unavailable in read-only mode.');
  if (options.dry_run === false && !options.confirm_plan_hash) throw new Error('Apply requires confirm_plan_hash from a dry run.');
  if (options.confirm_plan_hash && options.dry_run !== false) {
    throw new Error('confirm_plan_hash given but dry_run is still true; pass dry_run: false to apply');
  }
  return withReviewWrite(directory, async () => {
    const reading = await requireReading(directory);
    const target = writeTarget(ctx, reading.library);
    const { library, write_channel } = target;
    const currentNoteHtml = renderReadingNote(reading);
    const base = {
      schema_version: '1.0', plan_type: planType, target,
      reading_id: reading.reading_id, revision: reading.revision,
      snapshot_sha256: textHash(JSON.stringify(reading.annotations_snapshot)),
      units_sha256: unitsHash(reading.units),
      note_html_sha256: noteHash(currentNoteHtml),
      item_key: reading.item_key,
    } as const;
    const list = () => findManagedNote(reading.item_key, () => ctx.web.getItem(library, reading.item_key),
      (page) => ctx.web.getItemChildren(library, reading.item_key, { ...page, itemType: 'note', includeTrashed: true }));
    const baselinePath = join(directory, 'write-baseline.json');
    const baselineRaw = await readReviewFile(baselinePath);
    const baseline = baselineRaw ? baselineSchema.parse(JSON.parse(baselineRaw)) : undefined;
    const baselineMatches = (note: { key: string; html: string }) => baseline && sameLibrary(baseline.library, library)
      && baseline.write_channel === write_channel && baseline.note_key === note.key
      && baseline.normalized_html_sha256 === noteHash(note.html);
    const plans = join(directory, 'zotero-notes');
    const planPath = (hash: string) => join(plans, `${hash.slice(7)}.plan.json`);
    const stableKey = managedNoteKey(reading.item_key);
    if (options.dry_run !== false) {
      const takeover = options.takeover === true;
      let action: Action;
      try {
        const note = await list();
        const note_html = currentNoteHtml;
        if (!note) {
          if (baseline) throw new NoteConflict('The managed note no longer has its marker or is missing.');
          const occupiedKey = await ctx.web.getItem(library, stableKey).catch((error: unknown) => {
            if ((error as { status?: number } | undefined)?.status === 404) return undefined;
            throw error;
          });
          if (occupiedKey) throw new NoteConflict('The managed note key already belongs to an item without the expected marker.');
          action = { note_key: stableKey, decision: 'create', note_html };
        } else {
          const hash = noteHash(note.html);
          const matchesBaseline = baselineMatches(note);
          if (!matchesBaseline && !takeover) {
            const reason = baseline ? 'The managed note differs from the last write baseline.' : 'The managed note has no local write baseline.';
            throw new NoteConflict(`${reason} Use takeover: true to preview an explicit overwrite.`);
          }
          action = {
            note_key: note.key, expected_version: note.version, expected_html_sha256: hash, note_html,
            decision: hash === noteHash(note_html) || (matchesBaseline && baseline?.rendered_html_sha256 === noteHash(note_html))
              ? 'unchanged' : 'update',
          };
        }
      } catch (error) {
        if (!(error instanceof NoteConflict)) throw error;
        action = { note_key: stableKey, decision: 'conflict', reason: error.message };
      }
      const plan: Plan = { ...base, takeover, action };
      const plan_hash = planHash(plan);
      const plan_path = planPath(plan_hash);
      await writeReviewFile(plan_path, JSON.stringify({ plan_hash, ...plan }, null, 2) + '\n');
      return { dry_run: true, status: action.decision === 'conflict' ? 'conflict' : 'preview', plan_hash, plan_path, ...plan };
    }

    const plan_hash = reviewNotesHashSchema.parse(options.confirm_plan_hash);
    const raw = await readReviewFile(planPath(plan_hash));
    if (!raw) throw new Error('Close-reading note plan not found. Run dry_run and confirm its plan_hash.');
    const { plan_hash: savedHash, ...payload } = JSON.parse(raw);
    const plan = planSchema.parse(payload);
    if (plan_hash !== savedHash || plan_hash !== planHash(plan)) throw new Error('Close-reading note plan hash mismatch.');
    if (!sameLibrary(plan.target.library, library) || plan.target.write_channel !== write_channel) {
      throw new Error('The close-reading plan targets a different library or write channel. Preview again.');
    }
    if (plan.item_key !== base.item_key || plan.reading_id !== base.reading_id || plan.revision !== base.revision
        || plan.snapshot_sha256 !== base.snapshot_sha256) {
      throw new Error('Close reading or annotation snapshot changed after preview. Preview again.');
    }
    // #13: units / rendered note must still match the frozen plan (trimming reading.json after dry-run).
    if (plan.units_sha256 !== base.units_sha256 || plan.note_html_sha256 !== base.note_html_sha256) {
      throw Object.assign(
        new Error('plan_stale: close reading units or note HTML changed after preview. Run dry_run again.'),
        { code: 'plan_stale' },
      );
    }
    const { action } = plan;
    const receipt_path = join(plans, `${plan_hash.slice(7)}.${randomUUID()}.receipt.json`);
    const receipt = {
      receipt_type: planType, plan_hash, ...base, note_key: action.note_key,
      started_at: new Date().toISOString(),
    };
    await writeReviewFile(receipt_path, JSON.stringify({ ...receipt, status: 'pending' }) + '\n');
    let outcome: 'created' | 'updated' | 'unchanged' | 'conflict' | 'failed';
    let zotero_version: number | undefined;
    let reason: string | undefined;
    try {
      if (action.decision === 'conflict' || !action.note_html) throw new NoteConflict(action.reason);
      const note = await list();
      const hash = noteHash(action.note_html);
      if (note?.key === action.note_key && (noteHash(note.html) === hash ||
          (action.decision === 'unchanged' && noteHash(note.html) === action.expected_html_sha256)
          || (baselineMatches(note) && baseline?.rendered_html_sha256 === hash))) {
        // Recover a confirmed plan when Zotero committed but a previous apply lost its response.
        outcome = 'unchanged';
        zotero_version = note.version;
      } else if (action.decision === 'create') {
        if (note) throw new NoteConflict('A managed note appeared after preview.');
        const result = await ctx.web.writeItems(library, [{
          key: action.note_key, version: 0, itemType: 'note', parentItem: reading.item_key, note: action.note_html,
        }]);
        const failure = result.failed[0];
        if (failure) throw Object.assign(new Error(failure.message), { status: failure.code });
        const confirmation = result.successful.find(({ index, key }) => index === 0 && key === action.note_key);
        if (!confirmation) throw new Error('Zotero did not confirm creation of this note.');
        outcome = 'created';
        zotero_version = confirmation.version ?? result.newLibraryVersion;
      } else {
        if (action.decision !== 'update' || !note || note.key !== action.note_key
            || note.version !== action.expected_version || noteHash(note.html) !== action.expected_html_sha256) {
          throw new NoteConflict('The managed note changed or lost its marker after preview.');
        }
        zotero_version = await ctx.web.patchItem(library, note.key, { note: action.note_html }, note.version);
        outcome = 'updated';
      }
      const confirmed = outcome === 'unchanged' ? note : await list();
      if (!confirmed || confirmed.key !== action.note_key
          || (confirmed.version !== zotero_version && noteHash(confirmed.html) !== hash)) {
        throw new NoteConflict('The confirmed note could not be read back at the applied version.');
      }
      const appliedBaseline = baselineSchema.parse({
        note_key: action.note_key, library, write_channel, normalized_html_sha256: noteHash(confirmed.html), rendered_html_sha256: hash,
      });
      await writeReviewFile(baselinePath, JSON.stringify(appliedBaseline, null, 2) + '\n');
    } catch (error) {
      const stale = (error as { status?: number } | undefined)?.status === 412;
      outcome = stale || error instanceof NoteConflict ? 'conflict' : 'failed';
      reason = stale ? 'Zotero rejected a concurrent edit or create. Preview again.' : String(error instanceof Error ? error.message : error).slice(0, 500);
    }
    const result = { ...receipt, status: outcome, zotero_version, reason, updated_at: new Date().toISOString() };
    await writeReviewFile(receipt_path, JSON.stringify(result, null, 2) + '\n');
    return { dry_run: false, ...result, receipt_path };
  });
}
