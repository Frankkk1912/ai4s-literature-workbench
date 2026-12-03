import { z } from 'zod';
import { listReviewHighlights } from '../features/review/annotations.js';
import { searchReviewPassages } from '../features/review/passages.js';
import { ok, type ToolDefinition } from '../registry/registry.js';
import { projectDirectory, reviewItemKeys, reviewProjectArgs } from './review-args.js';

const reviewPassages: ToolDefinition = {
  name: 'review_passages',
  title: 'Search a local review corpus for passages',
  description: 'Rank English or Chinese corpus passages with BM25 or list Zotero PDF highlights with annotation page labels. Submit candidate quotes through review_evidence_add for verbatim checking.',
  inputSchema: {
    ...reviewProjectArgs,
    query: z.string().trim().min(1).max(2_000).optional().describe('Required for passages. Optional text filter for highlights.'),
    source: z.enum(['passages', 'annotations']).optional().describe('Defaults to passages.'),
    item_keys: reviewItemKeys.optional(),
    limit: z.number().int().min(1).max(30).optional().describe('Number of passages or highlights to return. Default 8.'),
    offset: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional().describe('Pagination offset for highlights.'),
  },
  annotations: { readOnlyHint: true, openWorldHint: true },
  handler: async (args, ctx) => {
    const directory = projectDirectory(args, ctx);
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
