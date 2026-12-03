import { constants } from 'node:fs';
import { open, readdir, realpath } from 'node:fs/promises';
import { extname, isAbsolute, join, relative } from 'node:path';
import { DEFAULT_PRECISE_MAX_BYTES } from '../fulltext/pdf-pages.js';
import { hasFileError } from './project.js';
import { attachmentKeySchema } from './schemas.js';

export interface LocalTextOptions {
  zotero_data_dir: string;
  linked_attachment_base_dir?: string;
}

function pathParts(value: string): string[] {
  const parts = value.split(/[/\\]/u);
  if (parts.includes('..') || value.includes('\0')) throw new Error('unsafe_local_path');
  return parts;
}

/** Check containment both before and after symlink resolution. */
async function confinedPath(root: string, parts: string[]): Promise<string> {
  const base = await realpath(root);
  const target = await realpath(join(base, ...parts));
  const offset = relative(base, target);
  if (isAbsolute(offset) || offset.split(/[/\\]/u)[0] === '..') throw new Error('unsafe_local_path');
  return target;
}

async function readBounded(path: string): Promise<Buffer> {
  const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw new Error('unsafe_local_path');
    if (stat.size > DEFAULT_PRECISE_MAX_BYTES) throw new Error('local_file_too_large');
    const bytes = Buffer.allocUnsafe(stat.size + 1);
    let length = 0;
    while (length < bytes.length) {
      const { bytesRead } = await handle.read(bytes, length, bytes.length - length);
      if (!bytesRead) break;
      length += bytesRead;
    }
    if (length !== stat.size) throw new Error('local_file_changed');
    return bytes.subarray(0, length);
  } finally {
    await handle.close();
  }
}

export async function readLocalPdf(
  options: LocalTextOptions,
  key: string,
  attachment: { filename?: unknown; linkMode?: unknown; path?: unknown },
): Promise<Uint8Array | undefined> {
  attachmentKeySchema.parse(key);
  if (attachment.linkMode === 'linked_file') {
    const path = attachment.path;
    if (typeof path !== 'string' || !path) return;
    if (path.startsWith('attachments:')) {
      if (!options.linked_attachment_base_dir) return;
      const parts = pathParts(path.slice('attachments:'.length));
      if (!parts.every((part) => part && part !== '.' && !part.includes(':'))) throw new Error('unsafe_local_path');
      if (extname(parts.at(-1)!).toLowerCase() !== '.pdf') return;
      return readBounded(await confinedPath(options.linked_attachment_base_dir, parts));
    }
    pathParts(path);
    if (!isAbsolute(path)) throw new Error('unsafe_local_path');
    if (extname(path).toLowerCase() !== '.pdf') return;
    // An absolute ZotFile path is explicitly supported for local personal-library attachments.
    return readBounded(await realpath(path));
  }
  const storage = ['storage', key];
  const root = options.zotero_data_dir;
  const filename = attachment.filename;
  if (typeof filename === 'string' && filename) {
    if (pathParts(filename).length !== 1 || filename.includes(':')) throw new Error('unsafe_local_path');
    if (extname(filename).toLowerCase() === '.pdf') {
      try {
        return await readBounded(await confinedPath(root, [...storage, filename]));
      } catch (error) {
        if (!hasFileError(error, 'ENOENT')) throw error;
      }
    }
  }
  const directory = await confinedPath(root, storage);
  const pdfs = (await readdir(directory)).filter((name) => extname(name).toLowerCase() === '.pdf').sort();
  if (pdfs.length) return readBounded(await confinedPath(root, [...storage, pdfs[0]!]));
}

export async function readLocalTextCache(options: LocalTextOptions, key: string): Promise<string> {
  const path = await confinedPath(options.zotero_data_dir, ['storage', attachmentKeySchema.parse(key), '.zotero-ft-cache']);
  return (await readBounded(path)).toString('utf8');
}
