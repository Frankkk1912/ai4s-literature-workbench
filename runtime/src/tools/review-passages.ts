import { z } from 'zod';
import { listCloseReadingPassages } from '../features/close-reading/passages.js';
import { sectionNames } from '../features/close-reading/schemas.js';
import { listReviewHighlights } from '../features/review/annotations.js';
import { searchReviewPassages } from '../features/review/passages.js';
import { ok, type ToolDefinition } from '../registry/registry.js';
import { projectDirectory, reviewItemKeys, reviewProjectArgs } from './review-args.js';

const reviewPassages: ToolDefinition = {
  name: 'review_passages',
  title: 'Search a local review corpus for passages',
  description: 'Browse verified local close-reading quotes that match the project corpus (source close_reading), list Zotero PDF highlights, or rank English or Chinese corpus passages with BM25. Select close-reading units for close_reading_promote; use review_evidence_add for other candidate quotes.',
  inputSchema: {
    ...reviewProjectArgs,
    query: z.string().trim().min(1).max(2_000).optional().describe('Required for passages. Optional text filter for annotations or close-reading quotes.'),
    source: z.enum(['passages', 'annotations', 'close_reading']).optional().describe('Defaults to passages.'),
    item_keys: reviewItemKeys.optional(),
    section: z.enum(sectionNames).optional().describe('Filter close-reading units by reading section. Unassigned units are under other.'),
    limit: z.number().int().min(1).max(30).optional().describe('Number of passages or quote candidates to return. Default 8.'),
    offset: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional().describe('Pagination offset for annotations or close-reading quotes.'),
    item_offset: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional()
      .describe('Separate offset for the close-reading inventory (30 items per page).'),
  },
  annotations: { readOnlyHint: true, openWorldHint: true },
  handler: async (args, ctx) => {
    const directory = projectDirectory(args, ctx);
    if (args.source === 'close_reading') {
      const result = await listCloseReadingPassages(ctx.config.dataDir, directory, args);
      return ok(result, `Returned ${result.candidates.length} of ${result.total} verified close-reading candidate(s). Select units for close_reading_promote.`);
    }
    if (args.source === 'annotations') {
      const result = await listReviewHighlights(directory, ctx.router, args);
      return ok(result, `Returned ${result.candidates.length} of ${result.total} Zotero highlight candidate(s).`);
    }
    if (!args.query) throw new Error('Provide query when searching corpus passages.');
    const result = await searchReviewPassages(directory, args.query, args.limit, args.item_keys);
    return ok(result, `Found ${result.passages.length} review passage(s).`);
  },
};

export default reviewPassages;
