import { z } from 'zod';
import type { ToolContext } from '../registry/registry.js';
import { reviewDirectory } from '../features/review/project.js';
import { attachmentKeySchema, reviewSlugSchema } from '../features/review/schemas.js';

export const libraryArgs = {
  library_type: z.enum(['user', 'group']).optional(),
  library_id: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional()
    .describe('Omit for the default library. Use 0 for the desktop personal library.'),
};

export const reviewProjectArgs = {
  slug: reviewSlugSchema.describe('Project slug in lower-kebab-case.'),
  ...libraryArgs,
};

export const reviewItemKeys = z.array(attachmentKeySchema).min(1).max(1_000);

type ProjectArgs = z.infer<z.ZodObject<typeof reviewProjectArgs>>;

export function reviewLibrary(args: Pick<ProjectArgs, 'library_type' | 'library_id'>, ctx: ToolContext) {
  const defaultLibrary = ctx.router.defaultLibrary();
  if (args.library_id === undefined) {
    if (args.library_type && args.library_type !== defaultLibrary.type) {
      throw new Error('Specify library_id when selecting a different library type.');
    }
    return defaultLibrary;
  }
  return { type: args.library_type ?? (args.library_id === 0 ? 'user' : 'group'), id: args.library_id } as const;
}

export function projectDirectory(args: ProjectArgs, ctx: ToolContext) {
  return reviewDirectory(ctx.config.dataDir, reviewLibrary(args, ctx), args.slug);
}
