import { basename, dirname, isAbsolute, resolve } from 'node:path';
import { z } from 'zod';
import { readReviewFile, reviewDirectory } from '../features/review/project.js';
import { exportReviewDraft } from '../features/review/render.js';
import { reviewLibrarySchema } from '../features/review/schemas.js';
import { verifyReviewDraft } from '../features/review/verify.js';
import { ok, type ToolContext, type ToolDefinition } from '../registry/registry.js';
import { projectDirectory, reviewProjectArgs } from './review-args.js';

const draftArgs = {
  ...reviewProjectArgs,
  slug: reviewProjectArgs.slug.optional(),
  project_dir: z.string().refine(isAbsolute, 'Use an absolute review project directory.').optional()
    .describe('Managed review project directory, as an alternative to slug and library.'),
  draft_text: z.string().regex(/\S/u).optional().describe('Inline Markdown draft.'),
  draft_file: z.string().regex(/\S/u).optional().describe('Absolute draft path, or a path relative to the project directory.'),
};

type DraftArgs = z.infer<z.ZodObject<typeof draftArgs>>;

async function readDraft(args: DraftArgs, ctx: ToolContext) {
  if (Boolean(args.slug) === Boolean(args.project_dir)) throw new Error('Provide either slug or project_dir.');
  if (Boolean(args.draft_text) === Boolean(args.draft_file)) throw new Error('Provide either draft_text or draft_file.');

  let directory: string;
  if (args.slug) {
    directory = projectDirectory({ ...args, slug: args.slug }, ctx);
  } else {
    if (args.library_type !== undefined || args.library_id !== undefined) {
      throw new Error('Use library selectors with slug.');
    }
    directory = resolve(args.project_dir!);
    const parent = /^(user|group)-(\d+)$/u.exec(basename(dirname(directory)));
    if (!parent) throw new Error('project_dir must be a managed review project directory.');
    const library = reviewLibrarySchema.parse({ type: parent[1], id: Number(parent[2]) });
    if (directory !== resolve(reviewDirectory(ctx.config.dataDir, library, basename(directory)))) {
      throw new Error('project_dir must be a managed review project directory.');
    }
  }
  const draft = args.draft_text ?? await readReviewFile(resolve(directory, args.draft_file!));
  if (!draft?.trim()) throw new Error('Draft is missing or empty.');
  return { directory, draft };
}

export const reviewVerifyDraft: ToolDefinition = {
  name: 'review_verify_draft',
  title: 'Verify review draft citations and claims',
  description: 'Audit Markdown citations against saved review evidence and the current corpus. Checks keys, hashes, quotes, locators, numeric claims, and coverage. Returns findings and a semantic-review skeleton. Optionally saves verification.json in the local project.',
  inputSchema: {
    ...draftArgs,
    write_report: z.boolean().optional().describe('Save verification.json in the project directory. Default false.'),
  },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  handler: async (args, ctx) => {
    const { directory, draft } = await readDraft(args as DraftArgs, ctx);
    const report = await verifyReviewDraft(directory, draft, args.write_report);
    return ok(report, `Checked ${report.summary.sentence_count} sentence(s). Found ${report.summary.errors} error(s) and ${report.summary.warnings} warning(s).`);
  },
};

export const reviewExport: ToolDefinition = {
  name: 'review_export',
  title: 'Export a review to Markdown or Zotero-enabled Word',
  description: 'Render a review draft and its bibliography with Vancouver, GB/T 7714-2015 numeric, or APA 7 in zh-CN or en-US. Citeproc style and locale default to project settings. Writes Markdown or a DOCX with live Zotero citations under the local project exports directory.',
  inputSchema: {
    ...draftArgs,
    format: z.enum(['markdown', 'docx']),
    style: z.string().trim().min(1).optional(),
    locale: z.enum(['zh-CN', 'en-US']).optional(),
  },
  annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
  handler: async (args, ctx) => {
    const { directory, draft } = await readDraft(args as DraftArgs, ctx);
    const result = await exportReviewDraft(directory, draft, { format: args.format, style: args.style, locale: args.locale }, ctx);
    return ok(result, `Exported ${result.citation_count} citation(s) to ${result.path}.`);
  },
};
