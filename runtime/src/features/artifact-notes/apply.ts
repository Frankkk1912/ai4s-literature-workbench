import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import type { LibraryRef } from '../../api/web-client.js';
import type { ToolContext } from '../../registry/registry.js';

export const artifactPlanHashSchema = z.string().regex(/^sha256:[0-9a-f]{64}$/u);
const tagSuffixSchema = z.string().trim().min(1).max(80).regex(/^[A-Za-z0-9][A-Za-z0-9_-]*$/u);

const planSchema = z.object({
  schema_version: z.literal('1.0'),
  plan_type: z.literal('zotero-artifact-note'),
  library: z.object({ type: z.enum(['user', 'group']), id: z.number().int().nonnegative() }),
  collection_key: z.string().min(1),
  tag: z.string().min(1),
  title: z.string().min(1),
  html: z.string().min(1),
  note_html: z.string().min(1),
}).strict();

type ArtifactPlan = z.infer<typeof planSchema>;
type ArtifactContext = Pick<ToolContext, 'web' | 'config'>;

function hashPlan(plan: ArtifactPlan): string {
  return `sha256:${createHash('sha256').update(JSON.stringify(planSchema.parse(plan))).digest('hex')}`;
}

function artifactTag(suffix: string): string {
  return `AI4S:Artifact:${tagSuffixSchema.parse(suffix)}`;
}

function noteHtml(title: string, html: string): string {
  const safeTitle = title.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
  return `<h1>${safeTitle}</h1>\n${html}`;
}

async function planDir(dataDir: string): Promise<string> {
  const directory = join(dataDir, 'artifact-notes');
  await mkdir(directory, { recursive: true });
  return directory;
}

function buildPlan(
  library: LibraryRef,
  args: { collection_key: string; tag_suffix: string; title: string; html: string },
): ArtifactPlan {
  const title = args.title.trim();
  const html = args.html.trim();
  if (!title) throw new Error('title must not be empty.');
  if (!html) throw new Error('html must not be empty.');
  return planSchema.parse({
    schema_version: '1.0',
    plan_type: 'zotero-artifact-note',
    library: { type: library.type, id: library.id },
    collection_key: args.collection_key,
    tag: artifactTag(args.tag_suffix),
    title,
    html,
    note_html: noteHtml(title, html),
  });
}

export async function applyArtifactNote(
  ctx: ArtifactContext,
  library: LibraryRef,
  args: {
    collection_key: string;
    tag_suffix: string;
    title: string;
    html: string;
    dry_run?: boolean;
    confirm_plan_hash?: string;
  },
) {
  if (args.confirm_plan_hash && args.dry_run !== false) {
    throw new Error('confirm_plan_hash given but dry_run is still true; pass dry_run: false to apply');
  }
  const plan = buildPlan(library, args);
  const plan_hash = hashPlan(plan);
  const directory = await planDir(ctx.config.dataDir);
  const plan_path = join(directory, `${plan_hash.slice(7)}.plan.json`);

  if (args.dry_run !== false) {
    await writeFile(plan_path, `${JSON.stringify({ plan_hash, ...plan }, null, 2)}\n`, 'utf8');
    return {
      dry_run: true,
      status: 'preview' as const,
      plan_hash,
      plan_path,
      collection_key: plan.collection_key,
      tag: plan.tag,
      title: plan.title,
      note_html: plan.note_html,
    };
  }

  const confirm = artifactPlanHashSchema.parse(args.confirm_plan_hash);
  if (confirm !== plan_hash) {
    throw new Error('confirm_plan_hash does not match the current artifact note plan. Re-run dry_run and confirm the new plan_hash.');
  }
  if (!ctx.web.canWrite) throw new Error('Saving artifact notes requires a Zotero write connection. Call setup_status.');
  await writeFile(plan_path, `${JSON.stringify({ plan_hash, ...plan }, null, 2)}\n`, 'utf8');
  const created = await ctx.web.writeItems(library, [{
    itemType: 'note',
    note: plan.note_html,
    tags: [{ tag: plan.tag }],
    collections: [plan.collection_key],
  }]);
  if (created.failed.length || !created.successful[0]?.key) {
    throw new Error(`Artifact note creation failed: ${JSON.stringify(created.failed)}`);
  }
  const note = created.successful[0];
  return {
    dry_run: false,
    status: 'created' as const,
    plan_hash,
    collection_key: plan.collection_key,
    tag: plan.tag,
    title: plan.title,
    note_key: note.key,
    zotero_version: note.version ?? created.newLibraryVersion ?? null,
  };
}
