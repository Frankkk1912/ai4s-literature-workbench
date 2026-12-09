import { createHash } from 'node:crypto';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { LibraryRef } from '../../api/web-client.js';
import type { ToolContext } from '../../registry/registry.js';
import { DEFAULT_PRECISE_MAX_BYTES } from '../fulltext/pdf-pages.js';
import { cloudLibrary, localOptions } from '../review/corpus.js';
import { unpaginatedPage } from '../review/corpus-text.js';
import { readLocalPdf, type LocalTextOptions } from '../review/local-text.js';
import { hasFileError, readReviewFile, textHash, writeReviewFile } from '../review/project.js';
import { attachmentKeySchema, parsePageCache, reviewLibrarySchema, type PdfPage } from '../review/schemas.js';
import { pdfContentHash } from '../review/pdf-text.js';
import { getCachedPdfPages } from '../review/text-layer.js';
import { field, itemData, listReviewPdfs, literatureItem, type ReviewAttachment } from '../review/zotero-items.js';
import { captureAnnotations } from './annotations.js';
import { type Prepared } from './schemas.js';

type Attachment = Prepared['attachments'][number];
export type SourceOptions = Partial<LocalTextOptions>;

export function readingDirectory(dataDir: string, library: LibraryRef, itemKey: string) {
  const lib = reviewLibrarySchema.parse(library);
  return join(dataDir, 'close-readings', `${lib.type}-${lib.id}`, attachmentKeySchema.parse(itemKey));
}

export async function listItemPdfs(ctx: ToolContext, library: LibraryRef, itemKey: string) {
  const item = await ctx.router.getItem(itemKey, { library });
  if (!literatureItem(item)) throw new Error(`Literature item ${itemKey} is missing or trashed.`);
  return { item: itemData(item), pdfs: await listReviewPdfs(ctx.router, library, itemKey) };
}

function cacheFile(directory: string, key: string, hash: string) {
  return join(directory, 'pages', `${key}.${hash}.json`);
}

async function readCache(directory: string, key: string, hash: string) {
  const raw = await readReviewFile(cacheFile(directory, key, hash));
  if (!raw) return;
  try {
    const result = parsePageCache(JSON.parse(raw));
    if (result.success && result.data.attachment_key === key && result.data.content_sha256 === hash) return result.data;
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
  }
}

async function reuseReviewCache(ctx: ToolContext, library: LibraryRef, directory: string, key: string, hash: string) {
  const root = join(ctx.config.dataDir, 'reviews', `${library.type}-${library.id}`);
  const candidates = await readdir(root, { withFileTypes: true }).catch((error: unknown) => {
    if (hasFileError(error, 'ENOENT')) return [];
    throw error;
  });
  for (const candidate of candidates) {
    if (!candidate.isDirectory()) continue;
    const cache = await readCache(join(root, candidate.name), key, hash);
    if (cache) {
      await writeReviewFile(cacheFile(directory, key, hash), JSON.stringify(cache) + '\n');
      return cache;
    }
  }
}

async function acquirePdf(
  directory: string, ctx: ToolContext, library: LibraryRef, pdf: ReviewAttachment, options: SourceOptions,
  previous?: Attachment,
): Promise<Attachment> {
  const base = { attachment_key: pdf.key, attachment_version: pdf.version };
  const local = await localOptions(ctx, library, options);
  const primary = ctx.router.defaultLibrary();
  const personal = library.type === 'user' && (library.id === 0 || (primary.type === 'user' && library.id === primary.id));
  const localFileApi = ctx.web.canWrite && !ctx.web.hasKey;
  const remote = localFileApi ? (personal ? { type: 'user' as const, id: 0 } : undefined) : cloudLibrary(ctx, library);
  let bytes: Uint8Array | undefined;
  let tooLarge = false;
  if (local) {
    try {
      bytes = await readLocalPdf(local, pdf.key, pdf.data);
    } catch (error) {
      tooLarge = error instanceof Error && error.message === 'local_file_too_large';
      if (tooLarge || (error instanceof Error && ['unsafe_local_path', 'local_file_changed'].includes(error.message))) {
        return { ...base, status: tooLarge ? 'too_large' : 'unreadable' };
      }
    }
  }
  if (!bytes && remote && pdf.data.linkMode !== 'linked_file') {
    if ((pdf.size ?? 0) > DEFAULT_PRECISE_MAX_BYTES) tooLarge = true;
    else {
      try {
        bytes = (await ctx.web.downloadFileBytes(remote, pdf.key, { maxBytes: DEFAULT_PRECISE_MAX_BYTES })).bytes;
      } catch (error) {
        tooLarge = (error as { status?: number } | undefined)?.status === 413;
      }
    }
  }
  if (tooLarge || (bytes && bytes.byteLength > DEFAULT_PRECISE_MAX_BYTES)) return { ...base, status: 'too_large' };
  const byte_md5 = bytes ? createHash('md5').update(bytes).digest('hex') : previous?.byte_md5;
  // Offline reuse is limited to this reading's cache with the same Zotero file metadata.
  const unchanged = pdf.version > 0 && pdf.version === previous?.attachment_version
    && byte_md5 && byte_md5 === field(pdf.data.md5)?.toLowerCase();
  const content_sha256 = bytes ? pdfContentHash(bytes) : unchanged ? previous?.content_sha256 : undefined;
  if (!content_sha256) return { ...base, status: 'unreadable' };
  const cached = await readCache(directory, pdf.key, content_sha256)
    ?? (bytes ? await reuseReviewCache(ctx, library, directory, pdf.key, content_sha256) : undefined);
  if (!cached && !bytes) return { ...base, status: 'unreadable' };
  try {
    const cache = cached ?? await getCachedPdfPages(directory, pdf.key, bytes!);
    return {
      ...base, content_sha256, byte_md5, pages: cache.pages.length,
      status: cache.text_status === 'full_text' ? 'pdf_text' : 'no_text',
    };
  } catch {
    return { ...base, content_sha256, byte_md5, status: 'extraction_failed' };
  }
}

export async function acquireSources(
  directory: string, ctx: ToolContext, library: LibraryRef, itemKey: string, revision: number,
  options: SourceOptions, previous?: Prepared,
): Promise<Prepared> {
  const { item, pdfs } = await listItemPdfs(ctx, library, itemKey);
  const attachments: Attachment[] = [];
  const captures: Prepared['annotations_snapshot']['attachments'] = [];
  for (const pdf of pdfs) {
    captures.push(await captureAnnotations(ctx, library, pdf));
    attachments.push(await acquirePdf(directory, ctx, library, pdf, options,
      previous?.attachments.find((entry) => entry.attachment_key === pdf.key)));
  }
  const primary = attachments.find(({ status }) => status === 'pdf_text') ?? attachments[0];
  const abstractText = field(item.abstractNote);
  const abstract = abstractText ? { text: abstractText, content_sha256: textHash(abstractText) } : undefined;
  const text_status = primary?.status === 'pdf_text' ? 'pdf_text' : abstract ? 'abstract_only'
    : captures.some(({ count }) => count > 0) ? 'annotations_only' : 'no_text';
  return {
    revision, item_key: itemKey, library, title: field(item.title) ?? itemKey,
    primary_attachment_key: primary?.attachment_key,
    text_status, text_notice: text_status === 'abstract_only' ? '仅有摘要' : undefined,
    attachments, abstract, annotations_snapshot: { attachments: captures },
  };
}

export async function preparedPages(directory: string, prepared: Prepared, attachment: string | null): Promise<PdfPage[] | undefined> {
  if (attachment === null) {
    if (prepared.abstract
        && textHash(prepared.abstract.text) === prepared.abstract.content_sha256) return [unpaginatedPage(prepared.abstract.text)];
    return;
  }
  const source = prepared.attachments.find(({ attachment_key }) => attachment_key === attachment);
  if (source?.status !== 'pdf_text' || !source.content_sha256) return;
  const cache = await readCache(directory, attachment, source.content_sha256);
  return cache?.text_status === 'full_text' ? cache.pages : undefined;
}
