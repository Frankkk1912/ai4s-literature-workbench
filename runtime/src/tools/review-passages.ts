import { z } from 'zod';
import { searchReviewPassages } from '../features/review/passages.js';
import { ok, type ToolDefinition } from '../registry/registry.js';
import { projectDirectory, reviewItemKeys, reviewProjectArgs } from './review-args.js';

const reviewPassages: ToolDefinition = {
  name: 'review_passages',
  title: 'Search a local review corpus for passages',
  description: 'Rank English or Chinese corpus passages with BM25 and return text and source locators. Use exact page labels for citations and pass an item key and quote to review_evidence_add.',
  inputSchema: {
    ...reviewProjectArgs,
    query: z.string().trim().min(1).max(2_000),
    item_keys: reviewItemKeys.optional(),
    limit: z.number().int().min(1).max(30).optional().describe('Number of ranked passages to return. Default 8.'),
  },
  annotations: { readOnlyHint: true, openWorldHint: false },
  handler: async (args, ctx) => {
    const result = await searchReviewPassages(projectDirectory(args, ctx), args.query, args.limit, args.item_keys);
    return ok(result, `Found ${result.passages.length} review passage(s).`);
  },
};

export default reviewPassages;
