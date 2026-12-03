import { z } from 'zod';
import { reviewNotesHashSchema, syncReviewNotes } from '../features/review/notes-plan.js';
import { ok, type ToolDefinition } from '../registry/registry.js';
import { projectDirectory, reviewProjectArgs } from './review-args.js';

export const zoteroApplyReviewNotes: ToolDefinition = {
  name: 'zotero_apply_review_notes',
  title: 'Preview or apply traceable review notes to Zotero',
  description: 'Preview one AI4S-Evidence child note per item with evidence cards. The default dry run saves a local plan. Apply with dry_run false and the approved confirm_plan_hash to write notes and save a local receipt. Updates only notes bearing this project marker.',
  inputSchema: {
    ...reviewProjectArgs,
    dry_run: z.boolean().optional().describe('Defaults to true.'),
    confirm_plan_hash: reviewNotesHashSchema.optional().describe('Required when dry_run is false. Copy plan_hash from the preview.'),
  },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  handler: async (args, ctx) => {
    if (ctx.config.readOnly) throw new Error('Review note sync is unavailable in read-only mode.');
    if (args.dry_run === false && !args.confirm_plan_hash) throw new Error('Apply requires confirm_plan_hash from a dry run.');
    const result = await syncReviewNotes(projectDirectory(args, ctx), ctx, args);
    return ok(result, `Review notes ${result.dry_run ? 'preview' : 'apply'} is ${result.status}.`);
  },
};
