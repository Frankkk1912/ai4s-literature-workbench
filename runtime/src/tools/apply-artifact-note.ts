import { z } from 'zod';
import { applyArtifactNote, artifactPlanHashSchema } from '../features/artifact-notes/apply.js';
import { ok, type ToolDefinition } from '../registry/registry.js';

export const zoteroApplyArtifactNote: ToolDefinition = {
  name: 'zotero_apply_artifact_note',
  title: 'Preview or apply a collection-level artifact note',
  description: 'Preview a collection-level AI4S:Artifact:* note (citation audit, reading plan, methods note, etc.). Default dry_run saves a local plan and returns status preview. Apply with dry_run false and confirm_plan_hash to create one independent note tagged AI4S:Artifact:<tag_suffix>.',
  inputSchema: {
    collection_key: z.string().min(1).describe('Zotero collection that should own the note.'),
    tag_suffix: z.string().min(1).describe('Suffix after AI4S:Artifact:, e.g. CitationAudit or ReadingPlan.'),
    title: z.string().min(1).describe('Note heading.'),
    html: z.string().min(1).describe('Note body HTML (already rendered).'),
    dry_run: z.boolean().optional().describe('Defaults to true (preview only).'),
    confirm_plan_hash: artifactPlanHashSchema.optional().describe('Required when dry_run is false. Copy plan_hash from the preview.'),
    library_type: z.enum(['user', 'group']).optional(),
    library_id: z.number().int().optional(),
  },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  handler: async (args, ctx) => {
    if (ctx.config.readOnly) throw new Error('Artifact notes are unavailable in read-only mode.');
    if (args.dry_run === false && !args.confirm_plan_hash) {
      throw new Error('Apply requires confirm_plan_hash from a dry run.');
    }
    const library = ctx.router.defaultLibrary();
    const target = {
      type: args.library_type ?? library.type,
      id: args.library_id ?? library.id,
    };
    const result = await applyArtifactNote(ctx, target, args);
    return ok(result, `Artifact note ${result.dry_run ? 'preview' : 'apply'} is ${result.status}.`);
  },
};
