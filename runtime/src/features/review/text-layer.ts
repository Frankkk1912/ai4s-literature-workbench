import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { BM25Index } from '../search/bm25.js';
import {
  normalizeForAlignment,
  normalizeForMatch,
  normalizeForMatchWithOffsets,
  normalizeQuoteNeedle,
} from './match-normalization.js';
import { extractPdfPages, hasPageText, pdfContentHash } from './pdf-text.js';
import { attachmentKeySchema, pageCacheSchema, parsePageCache, type PageCache, type PdfPage } from './schemas.js';

export {
  dehyphenateLineBreaks,
  normalizeForMatch,
  normalizeForMatchWithOffsets,
  normalizeQuoteNeedle,
} from './match-normalization.js';
export { extractPdfPages, type PdfText } from './pdf-text.js';

export const PAGE_SEPARATOR = '\n\n';

interface PageLocation {
  page: number;
  page_label: string;
  paragraph: number;
  char_start: number;
  page_char_start: number;
}

interface QuoteCandidate extends PageLocation {
  text: string;
  char_end: number;
  page_char_end: number;
  score: number;
}

export type QuoteLocation =
  | ({ found: true; match: 'exact' | 'normalized'; ambiguous_location?: true } & Omit<QuoteCandidate, 'text' | 'score'>)
  | { found: false; reason: 'no_text' | 'not_found'; candidates: QuoteCandidate[] };

function pageLocation(page: PdfPage, pageStart: number, start: number): PageLocation {
  const paragraph = page.paragraphs.find((p) => start < p.char_end);
  return {
    page: page.page,
    page_label: page.page_label,
    paragraph: paragraph?.index ?? page.paragraphs.at(-1)?.index ?? 1,
    char_start: pageStart + start,
    page_char_start: start,
  };
}

export function* pageOffsets(pages: readonly PdfPage[]) {
  let offset = 0;
  for (const page of pages) {
    yield { page, offset };
    offset += page.text.length + PAGE_SEPARATOR.length;
  }
}

/** First page-local verbatim match after normalization, in physical page order. */
export function locateQuote(
  pages: readonly PdfPage[],
  quote: string,
  options: { detectAmbiguity?: boolean; includeUnscoredCandidates?: boolean; onlyPage?: number; allowShortText?: boolean } = {},
): QuoteLocation {
  if (!options.allowShortText && !hasPageText(pages)) return { found: false, reason: 'no_text', candidates: [] };
  // Drop a trailing soft hyphen so pasted review_passages fragments ending at "Buf-" still match.
  const needle = normalizeQuoteNeedle(quote);
  if (!needle) return { found: false, reason: 'not_found', candidates: [] };

  let first: Extract<QuoteLocation, { found: true }> | undefined;
  for (const { page, offset } of pageOffsets(pages)) {
    if (options.onlyPage !== undefined && page.page !== options.onlyPage) continue;
    const normalized = normalizeForMatchWithOffsets(page.text);
    for (let i = normalized.text.indexOf(needle); i !== -1; i = normalized.text.indexOf(needle, i + 1)) {
      const start = normalized.starts[i]!;
      const end = normalized.ends[i + needle.length - 1]!;
      const raw = page.text.slice(start, end);
      // Reject matches that use only part of a compatibility glyph such as the “ffi” ligature.
      // Allow the same trailing soft-hyphen stripping used on the needle (#12).
      if (normalizeQuoteNeedle(raw) !== needle) continue;
      if (first) return { ...first, ambiguous_location: true };
      first = {
        found: true,
        ...pageLocation(page, offset, start),
        char_end: offset + end,
        page_char_end: end,
        match: raw === quote ? 'exact' : 'normalized',
      };
      if (!options.detectAmbiguity) return first;
    }
  }
  if (first) return first;

  const candidates: Omit<QuoteCandidate, 'score'>[] = [];
  const index = new BM25Index();
  for (const { page, offset } of pageOffsets(pages)) {
    if (options.onlyPage !== undefined && page.page !== options.onlyPage) continue;
    for (const p of page.paragraphs) {
      const text = page.text.slice(p.char_start, p.char_end);
      index.addDoc(String(candidates.length), normalizeForMatch(text));
      candidates.push({
        ...pageLocation(page, offset, p.char_start),
        text,
        char_end: offset + p.char_end,
        page_char_end: p.char_end,
      });
    }
  }
  const hits = index.search(needle, 3);
  if (options.includeUnscoredCandidates) {
    for (let i = 0; i < candidates.length && hits.length < 3; i++) {
      if (!hits.some((hit) => hit.id === String(i))) hits.push({ id: String(i), score: 0 });
    }
  }
  return {
    found: false,
    reason: 'not_found',
    candidates: hits.map(({ id, score }) => ({ ...candidates[Number(id)]!, score })),
  };
}

interface Alignment {
  cloudStart: number;
  page: PdfPage;
  pageStart: number;
  pageOffsets: number[];
}

/**
 * Map a Zotero cloud UTF-16 offset to PDF page, paragraph and PDF offsets. Whitespace
 * differences are ignored for alignment only. With different content, use unique page
 * or paragraph anchors. An unaligned or ambiguous cloud offset returns undefined.
 */
export function alignCloudFulltext(cloudText: string, pages: readonly PdfPage[]) {
  const cloud = normalizeForAlignment(cloudText);
  const normalizedPages = Array.from(pageOffsets(pages), ({ page, offset }) => ({
    page,
    pageStart: offset,
    ...normalizeForAlignment(page.text),
  }));
  const sameContent = normalizedPages.map((page) => page.text).join('') === cloud.text;
  const segments: Alignment[] = [];
  let cursor = 0;

  const uniqueStart = (needle: string) => {
    if (!needle) return -1;
    const start = cloud.text.indexOf(needle);
    return start >= 0 && cloud.text.indexOf(needle, start + 1) === -1 ? start : -1;
  };

  for (const { page, pageStart, text, starts } of normalizedPages) {
    const cloudStart = sameContent ? cursor : uniqueStart(text);
    if (text && cloudStart >= 0) {
      segments.push({ cloudStart, page, pageStart, pageOffsets: starts });
    } else if (text) {
      for (const paragraph of page.paragraphs) {
        const normalized = normalizeForAlignment(page.text.slice(paragraph.char_start, paragraph.char_end));
        const start = uniqueStart(normalized.text);
        if (start >= 0) segments.push({
          cloudStart: start,
          page,
          pageStart,
          pageOffsets: normalized.starts.map((offset) => offset + paragraph.char_start),
        });
      }
    }
    cursor += text.length;
  }

  return {
    locateOffset(cloudOffset: number): PageLocation | undefined {
      if (!Number.isInteger(cloudOffset) || cloudOffset < 0 || cloudOffset >= cloudText.length) return undefined;
      // Find the normalized character after any interior whitespace/hyphenation gap.
      let low = 0;
      let high = cloud.ends.length;
      while (low < high) {
        const middle = Math.floor((low + high) / 2);
        if (cloud.ends[middle]! <= cloudOffset) low = middle + 1;
        else high = middle;
      }
      const matches = segments.filter(({ cloudStart, pageOffsets }) =>
        low >= cloudStart && low < cloudStart + pageOffsets.length && cloudOffset >= cloud.starts[cloudStart]!);
      if (matches.length !== 1) return undefined;
      const segment = matches[0]!;
      return pageLocation(segment.page, segment.pageStart, segment.pageOffsets[low - segment.cloudStart]!);
    },
  };
}

/** Windows can reject a rename onto a file another process is replacing; retry briefly. */
async function renameWithRetry(from: string, to: string): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await rename(from, to);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (attempt >= 8 || (code !== 'EPERM' && code !== 'EACCES' && code !== 'EBUSY')) throw error;
      await new Promise((resolve) => setTimeout(resolve, 20 * (attempt + 1)));
    }
  }
}

/** Read through the caller's private cache. The hash is of the original PDF bytes. */
export async function getCachedPdfPages(cacheDir: string, attachmentKey: string, bytes: Uint8Array): Promise<PageCache> {
  const key = attachmentKeySchema.parse(attachmentKey);
  const hash = pdfContentHash(bytes);
  const directory = join(cacheDir, 'pages');
  const file = join(directory, `${key}.${hash}.json`);
  try {
    const cached = parsePageCache(JSON.parse(await readFile(file, 'utf8')));
    if (cached.success && cached.data.attachment_key === key && cached.data.content_sha256 === hash) return cached.data;
  } catch (error) {
    if (!(error instanceof SyntaxError) && (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }

  const extracted = await extractPdfPages(bytes);
  const cached = pageCacheSchema.parse({ schema_version: '1.0', attachment_key: key, ...extracted });
  await mkdir(directory, { recursive: true });
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, JSON.stringify(cached) + '\n', { flag: 'wx' });
    await renameWithRetry(temporary, file);
  } finally {
    await rm(temporary, { force: true });
  }
  return cached;
}
