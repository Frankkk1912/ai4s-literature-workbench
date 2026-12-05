import { basename, dirname, isAbsolute, resolve } from 'node:path';
import { z } from 'zod';
import { BbtClient } from '../api/bbt-client.js';
import { readReviewFile, reviewDirectory } from '../features/review/project.js';
import { exportReviewDraft, REVIEW_EXPORT_FORMATS } from '../features/review/render.js';
import { reviewCitationStyleSchema, reviewLibrarySchema } from '../features/review/schemas.js';
import { semanticApplySchema, verifyReviewDraft } from '../features/review/verify.js';
import { writingModeSchema } from '../features/review/writing-standard.js';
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
  description: 'Audit Markdown citations against saved review evidence and the current corpus. Returns machine findings and a semantic-review skeleton. Submit apply_semantic to validate verdicts against the current sentence and quotes hashes and save verification.json.',
  inputSchema: {
    ...draftArgs,
    writing_mode: writingModeSchema.optional().describe('Check evidence-card coverage and 仅有摘要 labels for a proposal background or manuscript introduction.'),
    write_report: z.boolean().optional().describe('Save verification.json in the project directory. Default false.'),
    apply_semantic: semanticApplySchema.optional().describe('Submit verdicts with the skeleton IDs, sentence and quotes hashes, and rationale. Applying saves verification.json.'),
  },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  handler: async (args, ctx) => {
    const { directory, draft } = await readDraft(args as DraftArgs, ctx);
    const report = await verifyReviewDraft(directory, draft, args.write_report, args.apply_semantic, args.writing_mode);
    return ok(report, `Checked ${report.summary.sentence_count} sentence(s). Found ${report.summary.errors} error(s), ${report.summary.warnings} warning(s), and ${report.summary.semantic.pending} pending semantic verdict(s).`);
  },
};

export const reviewExport: ToolDefinition = {
  name: 'review_export',
  title: 'Export a review with citations and a bibliography audit',
  description: 'Export styled Markdown, a DOCX with live Zotero citations, Pandoc Markdown with a CSL-JSON bibliography, Zotero RTF Scan, or ODF Scannable Cite Markdown. Style and locale default to project settings. Bundled and previously fetched CSL styles are available offline. Writes under the local project exports directory.',
  inputSchema: {
    ...draftArgs,
    format: z.enum(REVIEW_EXPORT_FORMATS),
    style: reviewCitationStyleSchema.optional()
      .describe('CSL style ID, Zotero style URL (HTTP or HTTPS), or common alias. The style controls citation formatting.'),
    locale: z.enum(['zh-CN', 'en-US']).optional(),
  },
  annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
  handler: async (args, ctx) => {
    const { directory, draft } = await readDraft(args as DraftArgs, ctx);
    const bbt = args.format === 'pandoc' && ctx.local ? new BbtClient({ port: ctx.config.localPort }) : undefined;
    const result = await exportReviewDraft(directory, draft, { format: args.format, style: args.style, locale: args.locale }, { ...ctx, bbt });
    return ok(result, `Exported ${result.citation_count} citation(s) to ${result.path}.`);
  },
};
