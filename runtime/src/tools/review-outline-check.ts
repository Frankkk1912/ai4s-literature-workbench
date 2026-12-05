import { isAbsolute } from 'node:path';
import { z } from 'zod';
import { checkReviewOutline } from '../features/review/outline.js';
import { writingModeSchema } from '../features/review/writing-standard.js';
import { ok, type ToolDefinition } from '../registry/registry.js';
import { projectDirectory, reviewProjectArgs } from './review-args.js';

export const reviewOutlineCheck: ToolDefinition = {
  name: 'review_outline_check',
  title: 'Check the evidence behind a review outline',
  description: 'Audit a project outline.json or Markdown heading-and-bullet outline against the local corpus and evidence cards. Reports unsupported claims and sections, unknown references, and coverage gaps.',
  inputSchema: {
    ...reviewProjectArgs,
    writing_mode: writingModeSchema.optional().describe('Check required moves and 仅有摘要 labels for a proposal background or manuscript introduction.'),
    outline_text: z.string().optional().describe('Inline Markdown outline.'),
    outline_file: z.string().regex(/\.(?:json|md|markdown)$/iu)
      .refine((file) => !isAbsolute(file) && !file.split(/[/\\]/u).includes('..') && !file.includes('\0'), 'Use a path relative to the review project.')
      .optional().describe('Project-relative JSON or Markdown outline. Default outline.json.'),
  },
  annotations: { readOnlyHint: true, openWorldHint: false },
  handler: async (args, ctx) => {
    if (args.outline_text !== undefined && args.outline_file !== undefined) throw new Error('Provide either outline_text or outline_file.');
    const result = await checkReviewOutline(projectDirectory(args, ctx), args);
    return ok(result, result.report);
  },
};
