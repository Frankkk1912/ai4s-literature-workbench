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

export type LinkedFileErrorCode =
  | 'linked_file_absolute_foreign_path'
  | 'linked_file_outside_base_dir'
  | 'linked_file_missing'
  | 'unsafe_local_path';

export class LinkedFileError extends Error {
  readonly code: LinkedFileErrorCode;
  readonly path?: string;
  readonly platform?: string;

  constructor(code: LinkedFileErrorCode, message: string, details: { path?: string; platform?: string } = {}) {
    super(message);
    this.name = 'LinkedFileError';
    this.code = code;
    this.path = details.path;
    this.platform = details.platform;
  }
}

function pathParts(value: string): string[] {
  const parts = value.split(/[/\\]/u);
  if (parts.includes('..') || value.includes('\0')) {
    throw new LinkedFileError('unsafe_local_path', 'unsafe_local_path', { path: value });
  }
  return parts;
}

function looksLikeWindowsAbsolute(path: string): boolean {
  return /^[A-Za-z]:[\\/]/u.test(path) || path.startsWith('\\\\') || path.startsWith('//');
}

function foreignAbsolutePath(path: string, platform = process.platform): LinkedFileError | undefined {
  if (platform.startsWith('win')) return undefined;
  if (!looksLikeWindowsAbsolute(path)) return undefined;
  return new LinkedFileError(
    'linked_file_absolute_foreign_path',
    `linked_file_absolute_foreign_path: rejected ${path} on ${platform}. Convert the link to a stored Zotero copy, or supply a path prefix map / copy the file under linked_attachment_base_dir.`,
    { path, platform },
  );
}

/** Check containment both before and after symlink resolution. */
async function confinedPath(root: string, parts: string[], original?: string): Promise<string> {
  try {
    const base = await realpath(root);
    const target = await realpath(join(base, ...parts));
    const offset = relative(base, target);
    if (isAbsolute(offset) || offset.split(/[/\\]/u)[0] === '..') {
      throw new LinkedFileError(
        'linked_file_outside_base_dir',
        `linked_file_outside_base_dir: ${original ?? join(...parts)} is outside ${root}`,
        { path: original ?? join(root, ...parts) },
      );
    }
    return target;
  } catch (error) {
    if (error instanceof LinkedFileError) throw error;
    if (hasFileError(error, 'ENOENT')) {
      throw new LinkedFileError(
        'linked_file_missing',
        `linked_file_missing: ${original ?? join(root, ...parts)}`,
        { path: original ?? join(root, ...parts) },
      );
    }
    throw error;
  }
}

async function readBounded(path: string): Promise<Buffer> {
  const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw new LinkedFileError('unsafe_local_path', 'unsafe_local_path', { path });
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
      if (!parts.every((part) => part && part !== '.' && !part.includes(':'))) {
        throw new LinkedFileError('unsafe_local_path', 'unsafe_local_path', { path });
      }
      if (extname(parts.at(-1)!).toLowerCase() !== '.pdf') return;
      try {
        return await readBounded(await confinedPath(options.linked_attachment_base_dir, parts, path));
      } catch (error) {
        if (error instanceof LinkedFileError) throw error;
        if (hasFileError(error, 'ENOENT')) {
          throw new LinkedFileError('linked_file_missing', `linked_file_missing: ${path}`, { path });
        }
        throw error;
      }
    }
    const foreign = foreignAbsolutePath(path);
    if (foreign) throw foreign;
    pathParts(path);
    if (!isAbsolute(path)) throw new LinkedFileError('unsafe_local_path', 'unsafe_local_path', { path });
    if (extname(path).toLowerCase() !== '.pdf') return;
    // An absolute ZotFile path is explicitly supported for local personal-library attachments.
    try {
      return await readBounded(await realpath(path));
    } catch (error) {
      if (hasFileError(error, 'ENOENT')) {
        throw new LinkedFileError('linked_file_missing', `linked_file_missing: ${path}`, { path });
      }
      throw error;
    }
  }
  const storage = ['storage', key];
  const root = options.zotero_data_dir;
  const filename = attachment.filename;
  if (typeof filename === 'string' && filename) {
    if (pathParts(filename).length !== 1 || filename.includes(':')) {
      throw new LinkedFileError('unsafe_local_path', 'unsafe_local_path', { path: filename });
    }
    if (extname(filename).toLowerCase() === '.pdf') {
      try {
        return await readBounded(await confinedPath(root, [...storage, filename]));
      } catch (error) {
        if (error instanceof LinkedFileError && error.code === 'linked_file_missing') {
          // Fall through to directory scan for storage PDFs.
        } else if (!hasFileError(error, 'ENOENT')) {
          throw error;
        }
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
