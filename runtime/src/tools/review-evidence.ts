import { z } from 'zod';
import { addReviewEvidence, evidenceDraftSchema, listReviewEvidence } from '../features/review/evidence-store.js';
import { claimTypeSchema, supportTierSchema } from '../features/review/schemas.js';
import { ok, type ToolDefinition } from '../registry/registry.js';
import { projectDirectory, reviewItemKeys, reviewProjectArgs } from './review-args.js';

export const reviewEvidenceAdd: ToolDefinition = {
  name: 'review_evidence_add',
  title: 'Verify and save verbatim review evidence',
  description: 'Verify quotes against the local corpus and save each accepted evidence card. Returns stable card IDs or rejection reasons with candidate passages. An existing card for the same normalized quote and claim is reused.',
  inputSchema: {
    ...reviewProjectArgs,
    cards: z.union([evidenceDraftSchema, z.array(evidenceDraftSchema).min(1).max(30)]),
  },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  handler: async (args, ctx) => {
    const drafts = Array.isArray(args.cards) ? args.cards : [args.cards];
    const result = await addReviewEvidence(projectDirectory(args, ctx), drafts);
    return ok(result, `Checked ${result.results.length} evidence submission(s).`);
  },
};

export const reviewEvidenceList: ToolDefinition = {
  name: 'review_evidence_list',
  title: 'List or export local review evidence',
  description: 'Read evidence cards by item, claim type, support tier, or claim text. Return JSON cards and optionally a Markdown or CSV table.',
  inputSchema: {
    ...reviewProjectArgs,
    item_keys: reviewItemKeys.optional(),
    claim_type: claimTypeSchema.optional(),
    support_tier: supportTierSchema.optional(),
    query: z.string().trim().min(1).max(2_000).optional().describe('Case-insensitive substring in the claim.'),
    format: z.enum(['json', 'markdown', 'csv']).optional(),
    limit: z.number().int().min(1).max(100).optional().describe('Number of cards to return. Default 50.'),
    offset: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
  },
  annotations: { readOnlyHint: true, openWorldHint: false },
  handler: async (args, ctx) => {
    const result = await listReviewEvidence(projectDirectory(args, ctx), args);
    return ok(result, `Returned ${result.cards.length} of ${result.total} matching evidence card(s).`);
  },
};
