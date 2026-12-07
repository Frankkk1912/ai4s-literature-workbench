import { createHash, randomUUID } from 'node:crypto';
import { mkdir, open, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import type { LibraryRef } from '../../api/web-client.js';
import { INVALID_STYLE, normalizeStyleId } from '../citation/styles.js';
import { reviewLibrarySchema, reviewProjectSchema, reviewSlugSchema, type ReviewProject } from './schemas.js';

export function reviewDirectory(dataDir: string, library: LibraryRef, slug: string): string {
  const lib = reviewLibrarySchema.parse(library);
  return join(dataDir, 'reviews', `${lib.type}-${lib.id}`, reviewSlugSchema.parse(slug));
}

export function textHash(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

export function hasFileError(error: unknown, code: string): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === code;
}

export async function readReviewFile(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, 'utf8');
  } catch (error) {
    if (!hasFileError(error, 'ENOENT')) throw error;
  }
}

export async function writeReviewFile(path: string, content: string | Uint8Array): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, content, { flag: 'wx', mode: 0o600 });
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
}

/** Serialize project mutations across MCP processes. Readers see complete files via atomic rename. */
export async function withReviewWrite<T>(directory: string, write: () => Promise<T>): Promise<T> {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const path = join(directory, '.review-write.lock');
  const lock = await open(path, 'wx', 0o600).catch((error: unknown) => {
    if (hasFileError(error, 'EEXIST')) throw new Error('Another review write holds the project lock. Retry after it finishes.');
    throw error;
  });
  try {
    return await write();
  } finally {
    await lock.close();
    await rm(path);
  }
}

export async function loadReviewProject(directory: string): Promise<ReviewProject> {
  const raw = await readReviewFile(join(directory, 'project.json'));
  if (raw === undefined) throw new Error('Review project not found. Run review_project_init first.');
  const project = reviewProjectSchema.parse(JSON.parse(raw));
  if (basename(directory) !== project.slug
      || basename(dirname(directory)) !== `${project.library.type}-${project.library.id}`) {
    throw new Error('Review project library or slug does not match its directory.');
  }
  return project;
}

type ProjectInput = Omit<ReviewProject, 'schema_version' | 'created_at' | 'citation'> & {
  citation?: Partial<ReviewProject['citation']>;
};

export async function initReviewProject(dataDir: string, input: ProjectInput, overwrite = false) {
  // #27: zh drafts default to GB/T numeric so CSL does not render Vancouver's [Internet]/载于: terms.
  const defaultStyle = input.language === 'zh'
    ? 'china-national-standard-gb-t-7714-2015-numeric'
    : 'vancouver';
  const style = normalizeStyleId(input.citation?.style ?? defaultStyle);
  if (!style) throw new Error(INVALID_STYLE);
  const project = reviewProjectSchema.parse({
    ...input,
    question: input.question.trim(),
    scope: { ...input.scope, item_keys: [...new Set(input.scope.item_keys)].sort() },
    citation: {
      style,
      locale: input.citation?.locale ?? (input.language === 'zh' ? 'zh-CN' : 'en-US'),
    },
    schema_version: '1.0',
    created_at: new Date().toISOString(),
  });
  if (!project.scope.collection_key && !project.scope.item_keys.length) {
    throw new Error('Specify scope.collection_key or at least one scope.item_keys entry.');
  }
  const directory = reviewDirectory(dataDir, project.library, project.slug);
  return withReviewWrite(directory, async () => {
    const path = join(directory, 'project.json');
    const raw = await readReviewFile(path);
    if (raw !== undefined) {
      const existing = reviewProjectSchema.parse(JSON.parse(raw));
      const existingStyle = normalizeStyleId(existing.citation.style);
      // Compare equivalent spellings without changing the saved project hash.
      const comparable = { ...existing, citation: { ...existing.citation, style: existingStyle }, created_at: project.created_at };
      if (JSON.stringify(comparable) === JSON.stringify(project)) {
        return { project: existing, status: 'existing' as const };
      }
      if (!overwrite) throw new Error('Review project already exists with different parameters. Pass overwrite: true to replace its settings.');
    }
    await writeReviewFile(path, JSON.stringify(project, null, 2) + '\n');
    return { project, status: raw === undefined ? 'created' as const : 'overwritten' as const };
  });
}
