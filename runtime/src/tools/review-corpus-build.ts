import { isAbsolute } from 'node:path';
import { z } from 'zod';
import { buildReviewCorpus } from '../features/review/corpus.js';
import { ok, type ToolDefinition } from '../registry/registry.js';
import { projectDirectory, reviewProjectArgs } from './review-args.js';

export const directoryPath = z.string().max(4_096).refine((path) => isAbsolute(path) && !path.includes('\0'), 'Expected an absolute directory path');

const reviewCorpusBuild: ToolDefinition = {
  name: 'review_corpus_build',
  title: 'Build a traceable review corpus from Zotero',
  description: 'Read the review scope from Zotero and build a local corpus. Reports exact PDF text, fallback text or missing text and suggests optional DOI retrieval. Use force to refresh changed attachments or annotations on unchanged parent items.',
  inputSchema: {
    ...reviewProjectArgs,
    force: z.boolean().optional(),
    max_items: z.number().int().positive().optional().describe('Abort before processing if the scope exceeds this size.'),
    zotero_data_dir: directoryPath.optional().describe('Zotero data directory for local PDF bytes. When omitted, the workbench detects it from ZOTERO_DATA_DIR, the running local API, Zotero prefs, or ~/Zotero.'),
    linked_attachment_base_dir: directoryPath.optional().describe('Base directory for ZotFile attachments: paths.'),
  },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  handler: async (args, ctx) => {
    const stats = await buildReviewCorpus(projectDirectory(args, ctx), ctx, args);
    return ok(stats, `${stats.total} corpus item(s). Processed ${stats.processed}, reused ${stats.skipped_unchanged}, removed ${stats.removed}.`);
  },
};

export default reviewCorpusBuild;
