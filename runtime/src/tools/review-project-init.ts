import { z } from 'zod';
import { initReviewProject } from '../features/review/project.js';
import { attachmentKeySchema, reviewCitationStyleSchema, reviewLanguageSchema } from '../features/review/schemas.js';
import { ok, type ToolDefinition } from '../registry/registry.js';
import { reviewLibrary, reviewProjectArgs } from './review-args.js';

const reviewProjectInit: ToolDefinition = {
  name: 'review_project_init',
  title: 'Initialize a local traceable review project',
  description: 'Save a research question, Zotero collection or item keys, language, and citation defaults in a local review project. Repeating the same settings returns the existing project.',
  inputSchema: {
    ...reviewProjectArgs,
    question: z.string().trim().min(1).max(4_000),
    language: reviewLanguageSchema,
    scope: z.object({
      collection_key: attachmentKeySchema.nullable().optional(),
      include_subcollections: z.boolean().optional(),
      item_keys: z.array(attachmentKeySchema).max(1_000).optional(),
    }).strict(),
    citation: z.object({
      style: reviewCitationStyleSchema.optional()
        .describe('CSL style ID, Zotero style URL (HTTP or HTTPS), or common alias. Default vancouver (numeric in parentheses).'),
      locale: z.string().trim().min(1).max(40).optional(),
    }).strict().optional(),
    overwrite: z.boolean().optional().describe('Replace conflicting project settings.'),
  },
  annotations: { readOnlyHint: false, idempotentHint: true, openWorldHint: false },
  handler: async (args, ctx) => {
    const result = await initReviewProject(ctx.config.dataDir, {
      slug: args.slug,
      question: args.question,
      language: args.language,
      library: reviewLibrary(args, ctx),
      scope: {
        collection_key: args.scope.collection_key ?? null,
        include_subcollections: args.scope.include_subcollections ?? false,
        item_keys: args.scope.item_keys ?? [],
      },
      citation: args.citation,
    }, args.overwrite);
    return ok(result, `Review project ${result.project.slug} (${result.status}).`);
  },
};

export default reviewProjectInit;
