import { join } from 'node:path';
import type { LibraryRef } from '../../api/web-client.js';
import type { ToolContext } from '../../registry/registry.js';
import { DEFAULT_PRECISE_MAX_BYTES } from '../fulltext/pdf-pages.js';
import { CJK_CHARACTERS } from '../search/tokenize.js';
import { loadCorpusPages, storeUnpaginatedText } from './corpus-text.js';
import { readLocalPdf, readLocalTextCache, type LocalTextOptions } from './local-text.js';
import { hasFileError, loadReviewProject, readReviewFile, textHash, withReviewWrite, writeReviewFile } from './project.js';
import { corpusEntrySchema, reviewCorpusSchema, type CorpusEntry, type ReviewProject } from './schemas.js';
import { getCachedPdfPages } from './text-layer.js';
import { field, itemData, itemKey, itemVersion, listAttachmentAnnotations, listReviewPdfs, literatureItem, pubmedId, zoteroPages, type ReviewAttachment } from './zotero-items.js';
import { detectZoteroDataDir } from './zotero-data-dir.js';

export { listAttachmentAnnotations } from './zotero-items.js';

type CorpusContext = Pick<ToolContext, 'router' | 'web' | 'local' | 'capabilities'>;
interface BuildOptions extends Partial<LocalTextOptions> {
  force?: boolean;
  max_items?: number;
}

const MAX_REPORTED_ITEMS = 50;
const NO_PDF = 'missing_pdf';

export async function loadReviewCorpus(directory: string, project?: ReviewProject) {
  const raw = await readReviewFile(join(directory, 'corpus.json'));
  if (raw === undefined) throw new Error('Review corpus not found. Run review_corpus_build first.');
  const corpus = reviewCorpusSchema.parse(JSON.parse(raw));
  if (project && corpus.project_sha256 && corpus.project_sha256 !== textHash(JSON.stringify(project))) {
    throw new Error('Review project settings changed. Run review_corpus_build for the current project.');
  }
  return corpus;
}

async function collectionKeys(router: CorpusContext['router'], project: ReviewProject): Promise<string[]> {
  const root = project.scope.collection_key;
  if (!root) return [];
  if (!project.scope.include_subcollections) return [root];
  const descendants = new Map<string, string[]>();
  for await (const collection of zoteroPages((page) => router.listCollections({ library: project.library, ...page }))) {
    const parent = field(itemData(collection).parentCollection);
    if (!parent) continue;
    const keys = descendants.get(parent) ?? [];
    keys.push(itemKey(collection));
    descendants.set(parent, keys);
  }
  const discovered = new Set([root]);
  for (const key of discovered) {
    for (const child of descendants.get(key) ?? []) discovered.add(child);
  }
  return [...discovered];
}

async function scopeItems(router: CorpusContext['router'], project: ReviewProject, maxItems?: number) {
  const items = new Map<string, any>();
  const missing: string[] = [];
  const library = project.library;
  const add = (item: any) => {
    if (!literatureItem(item)) return;
    const key = itemKey(item);
    const previous = items.get(key);
    if (!previous || itemVersion(item) > itemVersion(previous)) items.set(key, item);
    if (maxItems !== undefined && items.size > maxItems) {
      throw new Error(`Review scope exceeds max_items (${maxItems}). Use a smaller scope or raise the limit.`);
    }
  };
  for (const collectionKey of await collectionKeys(router, project)) {
    for await (const item of zoteroPages((page) => router.searchItems({
      library, collectionKey, top: true, includeTrashed: false, sort: 'dateAdded', direction: 'asc', ...page,
    }))) add(item);
  }
  for (const key of project.scope.item_keys) {
    if (items.has(key)) continue;
    const item = await router.getItem(key, { library }).catch((error: unknown) => {
      if ((error as { status?: number } | undefined)?.status !== 404) throw error;
      return undefined;
    });
    if (item == null || itemData(item).deleted) missing.push(key);
    else add(item);
  }
  return { items, missing };
}

export function detectReviewLanguage(text: string, fallback: CorpusEntry['lang']): CorpusEntry['lang'] {
  const hasCjk = new RegExp(`[${CJK_CHARACTERS}]`, 'u').test(text);
  const hasLatin = /\p{Script=Latin}{3}/u.test(text);
  return hasCjk ? (hasLatin ? 'mixed' : 'zh') : hasLatin ? 'en' : fallback;
}

function normalizeDoi(value: unknown): string | null {
  const doi = field(value)?.trim().replace(/^https?:\/\/(?:dx\.)?doi\.org\/|^doi:\s*/i, '').replace(/[\s.]+$/u, '').toLowerCase();
  return doi && /^10\.\d{4,9}\/\S+$/u.test(doi) ? doi : null;
}

export async function localOptions(ctx: CorpusContext, library: LibraryRef, options: BuildOptions): Promise<LocalTextOptions | undefined> {
  if (!ctx.local || !ctx.capabilities.localApi || library.type !== 'user') return;
  const primary = ctx.router.defaultLibrary();
  const personal = library.id === 0 || library.id === ctx.capabilities.cloud?.userID
    || (primary.type === 'user' && library.id === primary.id);
  if (!personal) return;
  if (options.zotero_data_dir) {
    return { zotero_data_dir: options.zotero_data_dir, linked_attachment_base_dir: options.linked_attachment_base_dir };
  }
  const detected = await detectZoteroDataDir();
  if (!detected) return;
  return {
    zotero_data_dir: detected.zotero_data_dir,
    linked_attachment_base_dir: options.linked_attachment_base_dir ?? detected.linked_attachment_base_dir,
  };
}

export function cloudLibrary(ctx: CorpusContext, library: LibraryRef): LibraryRef | undefined {
  if (library.id !== 0) return library;
  if (ctx.capabilities.cloud) return { type: 'user', id: ctx.capabilities.cloud.userID };
}

function pageTotal(value: unknown): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : 0;
}

async function tryPdf(
  directory: string,
  entry: CorpusEntry,
  key: string,
  read: () => Promise<Uint8Array | undefined>,
  readFailure: string,
): Promise<boolean> {
  let bytes: Uint8Array | undefined;
  try {
    bytes = await read();
  } catch (error) {
    const linked = error as { code?: string; message?: string };
    if (linked?.code === 'linked_file_absolute_foreign_path'
      || linked?.code === 'linked_file_outside_base_dir'
      || linked?.code === 'linked_file_missing') {
      entry.notes.push(linked.code, linked.message ?? linked.code);
    } else if (linked?.message === 'unsafe_local_path' || linked?.code === 'unsafe_local_path' || hasFileError(error, 'ELOOP')) {
      entry.notes.push('unsafe_local_path');
    } else if ((error as Error)?.message === 'local_file_too_large') {
      entry.notes.push('pdf_too_large');
    } else if (!hasFileError(error, 'ENOENT')) {
      entry.notes.push(readFailure);
    }
  }
  if (!bytes) return false;
  if (bytes.byteLength > DEFAULT_PRECISE_MAX_BYTES) {
    entry.notes.push('pdf_too_large');
    return false;
  }
  try {
    const cache = await getCachedPdfPages(directory, key, bytes);
    Object.assign(entry, {
      text_status: cache.text_status,
      text_source: 'pdf_bytes',
      content_sha256: cache.content_sha256,
      page_mapping: 'exact',
      pages: cache.pages.length,
      page_labels: cache.page_labels,
    });
    if (cache.text_status === 'no_text') entry.notes.push('pdf_has_no_text_layer');
    else entry.lang = detectReviewLanguage(cache.pages.map((page) => page.text).join(' '), entry.lang);
    return true;
  } catch {
    entry.notes.push('pdf_extraction_failed');
    return false;
  }
}

async function acquireText(
  directory: string,
  ctx: CorpusContext,
  library: LibraryRef,
  entry: CorpusEntry,
  pdf: ReviewAttachment,
  local: LocalTextOptions | undefined,
) {
  // Prefer local PDF bytes when enabled. Otherwise look up cloud text, then try
  // Web PDF bytes for exact pages. A usable PDF layout always wins over cached
  // cloud text. A successfully parsed scan falls through to the abstract.
  if (local && await tryPdf(directory, entry, pdf.key, () => readLocalPdf(local, pdf.key, pdf.data), 'local_pdf_read_failed')) return;

  const remote = cloudLibrary(ctx, library);
  let cloud: { content?: unknown; totalPages?: unknown; indexedPages?: unknown } | null = null;
  if (remote) {
    try {
      cloud = await ctx.web.getFullText(remote, pdf.key);
    } catch {
      entry.notes.push('cloud_fulltext_failed');
    }
    if (pdf.size && pdf.size > DEFAULT_PRECISE_MAX_BYTES) {
      entry.notes.push('pdf_too_large');
    } else if (await tryPdf(directory, entry, pdf.key, async () =>
      (await ctx.web.downloadFileBytes(remote, pdf.key)).bytes, 'web_pdf_download_failed')) return;
  }
  const cloudText = field(cloud?.content);
  if (cloudText) {
    const indexedPages = pageTotal(cloud?.indexedPages);
    entry.pages = Math.max(pageTotal(cloud?.totalPages), indexedPages);
    if (indexedPages) entry.indexed_pages = indexedPages;
    entry.text_source = 'zotero_cloud_fulltext';
    entry.content_sha256 = await storeUnpaginatedText(directory, pdf.key, cloudText);
    entry.text_status = 'full_text';
    entry.page_mapping = 'approximate';
    entry.lang = detectReviewLanguage(cloudText, entry.lang);
    return;
  }
  if (local) {
    let localText: string | undefined;
    try {
      localText = field(await readLocalTextCache(local, pdf.key));
    } catch (error) {
      const linked = error as { code?: string; message?: string };
      if (linked?.code === 'linked_file_absolute_foreign_path'
        || linked?.code === 'linked_file_outside_base_dir'
        || linked?.code === 'linked_file_missing') {
        entry.notes.push(linked.code, linked.message ?? linked.code);
      } else if (linked?.message === 'unsafe_local_path' || linked?.code === 'unsafe_local_path') {
        entry.notes.push('unsafe_local_path');
      } else if (!hasFileError(error, 'ENOENT')) entry.notes.push('local_ft_cache_read_failed');
    }
    if (localText) {
      entry.text_source = 'local_ft_cache';
      entry.content_sha256 = await storeUnpaginatedText(directory, pdf.key, localText);
      entry.text_status = 'full_text';
      entry.page_mapping = 'approximate';
      entry.lang = detectReviewLanguage(localText, entry.lang);
    }
  }
}

async function buildEntry(directory: string, ctx: CorpusContext, project: ReviewProject, item: any, options: BuildOptions) {
  const item_key = itemKey(item);
  const data = itemData(item);
  const entry: CorpusEntry = {
    schema_version: '1.0', item_key, item_version: itemVersion(item),
    title: field(data.title)?.trim() ?? item_key, doi: normalizeDoi(data.DOI),
    pmid: pubmedId({}, data) ?? null, attachment_key: null,
    text_status: 'no_text', text_source: null, content_sha256: null, page_mapping: 'none', pages: 0,
    page_labels: [], lang: detectReviewLanguage(field(data.language)?.toLowerCase().startsWith('zh') ? '中文' : field(data.title) ?? '', project.language),
    notes: [],
  };
  const library = project.library;
  const pdfs = await listReviewPdfs(ctx.router, library, item_key).catch(() => {
    entry.notes.push('attachment_lookup_failed');
    return [];
  });
  const pdf = pdfs[0];
  if (pdf) {
    entry.attachment_key = pdf.key;
    if (pdfs.length > 1) {
      entry.notes.push(`multiple_pdfs:${pdfs.length}`);
      entry.other_attachment_keys = pdfs.slice(1).map(({ key }) => key);
    }
    await acquireText(directory, ctx, library, entry, pdf, await localOptions(ctx, library, options));
    try {
      entry.annotations_count = (await listAttachmentAnnotations(ctx.router, library, pdf.key)).length;
    } catch {
      entry.notes.push('annotation_lookup_failed');
    }
    if (entry.text_status === 'no_text' && !entry.content_sha256) entry.notes.push('pdf_text_unavailable');
  } else if (!entry.notes.length) {
    entry.notes.push(NO_PDF);
  }

  const abstract = field(data.abstractNote);
  if (entry.text_status === 'no_text' && abstract) {
    entry.text_status = 'abstract_only';
    entry.abstract_text = abstract;
    entry.content_sha256 = textHash(abstract);
    entry.text_source = null;
    entry.page_mapping = 'none';
    entry.pages = 0;
    entry.page_labels = [];
    entry.lang = detectReviewLanguage(abstract, entry.lang);
  }
  return corpusEntrySchema.parse(entry);
}

function isReusable(directory: string, entry: CorpusEntry): Promise<boolean> | boolean {
  if (entry.text_status === 'no_text' && entry.content_sha256 === null) return true;
  return loadCorpusPages(directory, entry).then(Boolean);
}

export async function buildReviewCorpus(directory: string, ctx: CorpusContext, options: BuildOptions = {}) {
  // Read the project inside the same lock used by init and evidence writes.
  return withReviewWrite(directory, async () => {
    const project = await loadReviewProject(directory);
    const { items, missing } = await scopeItems(ctx.router, project, options.max_items);
    const previousRaw = await readReviewFile(join(directory, 'corpus.json'));
    const previous = previousRaw === undefined ? [] : reviewCorpusSchema.parse(JSON.parse(previousRaw)).entries;
    const old = new Map(previous.map((entry) => [entry.item_key, entry]));
    const entries: CorpusEntry[] = [];
    let skipped = 0;
    for (const key of [...items.keys()].sort()) {
      const item = items.get(key);
      const prior = old.get(key);
      if (!options.force && prior?.item_version === itemVersion(item) && await isReusable(directory, prior)) {
        entries.push(prior);
        skipped++;
      } else {
        entries.push(await buildEntry(directory, ctx, project, item, options));
      }
    }
    const corpus = { schema_version: '1.0', project_sha256: textHash(JSON.stringify(project)), entries };
    const serialized = JSON.stringify(corpus) + '\n';
    if (serialized !== previousRaw) await writeReviewFile(join(directory, 'corpus.json'), serialized);

    const by_status = { full_text: 0, abstract_only: 0, no_text: 0 };
    const by_source = { pdf_bytes: 0, zotero_cloud_fulltext: 0, local_ft_cache: 0, none: 0 };
    const failures = missing.map((item_key) => ({ item_key, reasons: ['item_not_found'] }));
    const suggestions = [];
    let multiple_pdfs = 0;
    for (const entry of entries) {
      by_status[entry.text_status]++;
      by_source[entry.text_source ?? 'none']++;
      if (entry.other_attachment_keys?.length) multiple_pdfs++;
      const reasons = [...new Set(entry.notes.filter((note) => !note.startsWith('multiple_pdfs:')))];
      if (reasons.length) failures.push({ item_key: entry.item_key, reasons });
      if (entry.doi && reasons.includes(NO_PDF)) suggestions.push({ item_key: entry.item_key, doi: entry.doi });
    }
    return {
      total: entries.length, by_status, by_source, multiple_pdfs,
      processed: entries.length - skipped, skipped_unchanged: skipped,
      removed: previous.filter(({ item_key }) => !items.has(item_key)).length,
      failures: failures.slice(0, MAX_REPORTED_ITEMS), failure_count: failures.length,
      suggestions: suggestions.slice(0, MAX_REPORTED_ITEMS), suggestion_count: suggestions.length,
      ...(suggestions.length ? {
        suggestion_action: 'Run zotero_fulltext_context for these items and consider fulltext_fetch_submit for eligible DOIs.',
      } : {}),
    };
  });
}
