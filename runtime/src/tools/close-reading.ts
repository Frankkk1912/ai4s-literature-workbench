import { z } from 'zod';
import { captureAnnotations, classifyAnnotations, cloudAnnotationNotice, mergeSnapshots } from '../features/close-reading/annotations.js';
import { importReadingNote } from '../features/close-reading/import-notes.js';
import { syncReadingNote } from '../features/close-reading/notes.js';
import { promoteReading, promotionSchema } from '../features/close-reading/promote.js';
import {
  annotationRef, latestSnapshot, loadPrepared, loadReading, prepareReading, readPreparedText, requireReading, submissionSchema, submitReading,
} from '../features/close-reading/reading.js';
import { revisionSchema } from '../features/close-reading/schemas.js';
import { listItemPdfs, readingDirectory } from '../features/close-reading/sources.js';
import { reviewNotesHashSchema } from '../features/review/notes-plan.js';
import { attachmentKeySchema, reviewSlugSchema } from '../features/review/schemas.js';
import { ok, type ToolContext, type ToolDefinition } from '../registry/registry.js';
import { libraryArgs, reviewLibrary } from './review-args.js';
import { directoryPath } from './review-corpus-build.js';

const target = { ...libraryArgs, item_key: attachmentKeySchema };
const localPdfPaths = {
  zotero_data_dir: directoryPath.optional().describe('Zotero data directory for local personal-library PDF bytes. When omitted, the workbench detects it from ZOTERO_DATA_DIR, the running local API, Zotero prefs, or ~/Zotero.'),
  linked_attachment_base_dir: directoryPath.optional().describe('Optional local base directory for relative linked PDFs.'),
};
const paging = {
  offset: z.number().int().nonnegative().optional(),
  limit: z.number().int().min(1).max(100).optional(),
};
const revision = revisionSchema.describe('Revision returned by close_reading_prepare.');

function findReading(args: { item_key: string; library_type?: 'user' | 'group'; library_id?: number }, ctx: ToolContext) {
  const library = reviewLibrary(args, ctx);
  return { library, directory: readingDirectory(ctx.config.dataDir, library, args.item_key) };
}

export const closeReadingTools: ToolDefinition[] = [
  {
    name: 'close_reading_annotations',
    title: 'List Zotero PDF annotations for close reading',
    description: 'Classify annotations across all PDF attachments for Zotero items, without a review project. Returns annotation metadata, separated quote and comment fields, and capture completeness. Cloud reads may omit unsynced annotations.',
    inputSchema: { ...libraryArgs, item_keys: z.array(attachmentKeySchema).min(1).max(20), ...paging },
    annotations: { readOnlyHint: true, openWorldHint: true },
    handler: async (args, ctx) => {
      const captures = [];
      const annotations = [];
      for (const item_key of new Set<string>(args.item_keys)) {
        const { library, directory } = findReading({ ...args, item_key }, ctx);
        const { pdfs } = await listItemPdfs(ctx, library, item_key);
        const fresh = [];
        for (const pdf of pdfs) fresh.push(await captureAnnotations(ctx, library, pdf));
        const [reading, prepared] = await Promise.all([loadReading(directory), loadPrepared(directory)]);
        const snapshot = mergeSnapshots(latestSnapshot(reading, prepared), { attachments: fresh });
        for (const capture of snapshot.attachments) {
          const { records, ...summary } = capture;
          captures.push({ item_key, ...summary });
          const unitsByAnnotation = new Map<string, Array<ReturnType<typeof classifyAnnotations>[number] & { ref: string }>>();
          for (const unit of classifyAnnotations({ attachments: [capture] })) {
            const key = unit.annotation_key!;
            const units = unitsByAnnotation.get(key) ?? [];
            units.push({ ...unit, ref: annotationRef(unit) });
            unitsByAnnotation.set(key, units);
          }
          for (const record of records) annotations.push({
            item_key, attachment_key: capture.attachment_key, ...record, units: unitsByAnnotation.get(record.annotation_key),
          });
        }
      }
      const offset = args.offset ?? 0;
      return ok({
        captures, total: annotations.length, offset, annotations: annotations.slice(offset, offset + (args.limit ?? 50)),
        notice: captures.some(({ read_source }) => read_source === 'cloud') ? cloudAnnotationNotice : undefined,
      }, `Found ${annotations.length} annotation record(s).`);
    },
  },
  {
    name: 'close_reading_prepare',
    title: 'Prepare versioned text and annotations for close reading',
    description: 'Capture current Zotero annotations and prepare local PDF page caches or an abstract. Use the returned revision to read text and then submit. No review project is required.',
    inputSchema: { ...target, ...localPdfPaths },
    annotations: { readOnlyHint: false, destructiveHint: false },
    handler: async (args, ctx) => {
      const { directory, library } = findReading(args, ctx);
      const prepared = await prepareReading(directory, ctx, library, args.item_key, args);
      return ok(prepared, `Prepared revision ${prepared.revision} (${prepared.text_notice ?? prepared.text_status}).`);
    },
  },
  {
    name: 'close_reading_text',
    title: 'Read paragraphs from a prepared close-reading revision',
    description: 'Page through paragraphs by attachment or physical PDF page at the prepared revision. Omit attachment and page for an abstract-only reading.',
    inputSchema: {
      ...target, revision, attachment_key: attachmentKeySchema.optional(), page: z.number().int().positive().optional(), ...paging,
    },
    annotations: { readOnlyHint: true },
    handler: async (args, ctx) => {
      const result = await readPreparedText(findReading(args, ctx).directory, args);
      return ok(result, `${result.paragraphs.length} of ${result.total} paragraph(s).`);
    },
  },
  {
    name: 'close_reading_submit',
    title: 'Submit a structured close reading with verified quotes',
    description: 'Save a prepared revision and its classified Zotero annotations. New AI units have a caller-chosen ref. Sections and supports can reference these refs, saved unit IDs, or annotation refs. PDF excerpts require an attachment key. Synthesis requires verified quote references. Pass mode "replace" to drop prior AI units instead of appending; after a revision conflict, prepare a new revision and resubmit all units.',
    inputSchema: { ...target, revision, ...submissionSchema.shape },
    annotations: { readOnlyHint: false, destructiveHint: false },
    handler: async (args, ctx) => {
      const reading = await submitReading(findReading(args, ctx).directory, args.revision, args);
      return ok({ reading }, `Saved close-reading revision ${reading.revision} (${reading.text_notice ?? reading.text_status}).`);
    },
  },
  {
    name: 'close_reading_get',
    title: 'Read a saved close-reading document',
    description: 'Return the current local reading, its quote verification, annotation snapshot, section references, and evidence-card links.',
    inputSchema: target,
    annotations: { readOnlyHint: true },
    handler: async (args, ctx) => {
      const reading = await requireReading(findReading(args, ctx).directory);
      return ok({ reading }, `Close-reading revision ${reading.revision}.`);
    },
  },
  {
    name: 'zotero_apply_close_reading_notes',
    title: 'Preview or apply the current close-reading child note',
    description: 'Default dry run previews one managed child note with verifiable quote locators. Apply with the confirmed plan hash. Takeover explicitly previews overwriting a managed note when its baseline is missing or differs.',
    inputSchema: {
      ...target, dry_run: z.boolean().optional(), confirm_plan_hash: reviewNotesHashSchema.optional(),
      takeover: z.boolean().optional().describe('Only for dry-run preview after reviewing a baseline conflict.'),
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
    handler: async (args, ctx) => {
      const result = await syncReadingNote(findReading(args, ctx).directory, ctx, args);
      return ok(result, `Close-reading note ${result.dry_run ? 'preview' : 'apply'}: ${result.status}.`);
    },
  },
  {
    name: 'close_reading_import_notes',
    title: 'Import and re-verify quotes from a synced Zotero close-reading note',
    description: 'Read a synced managed child note and re-verify each quote against its PDF attachment and content hash, or the current abstract. Save results in the local reading and report missing or mismatched sources.',
    inputSchema: { ...target, ...localPdfPaths },
    annotations: { readOnlyHint: false, destructiveHint: false },
    handler: async (args, ctx) => {
      const { directory, library } = findReading(args, ctx);
      const result = await importReadingNote(directory, ctx, library, args.item_key, args);
      return ok(result, `Re-verified ${result.verified_count} of ${result.results.length} note quote(s).`);
    },
  },
  {
    name: 'close_reading_promote',
    title: 'Submit verified close-reading quotes to a review project',
    description: 'Select eligible unit IDs from review_passages (source close_reading), and submit them with a claim and claim type to the specified project. The corpus must use the same attachment and content version or abstract. Returns accepted, duplicate, and rejected candidates.',
    inputSchema: {
      ...target, slug: reviewSlugSchema, review_library_type: libraryArgs.library_type, review_library_id: libraryArgs.library_id,
      revision: revisionSchema.optional().describe('Reading revision returned by review_passages. Rejects the selection if the reading has since changed.'),
      units: z.array(promotionSchema).min(1).max(100),
    },
    annotations: { readOnlyHint: false, destructiveHint: false },
    handler: async (args, ctx) => {
      const { directory, library } = findReading(args, ctx);
      const reviewLibraryRef = args.review_library_type === undefined && args.review_library_id === undefined ? library
        : reviewLibrary({ library_type: args.review_library_type, library_id: args.review_library_id }, ctx);
      const result = await promoteReading(directory, ctx.config.dataDir, reviewLibraryRef, args.slug, args.units, args.revision);
      return ok(result, `Submitted ${result.results.length} close-reading candidate(s).`);
    },
  },
];
