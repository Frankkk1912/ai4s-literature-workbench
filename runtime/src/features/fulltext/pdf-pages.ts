import { normalizeForMatch } from '../review/match-normalization.js';
import { extractPdfPages as extractReviewPages } from '../review/pdf-text.js';

/**
 * Default cap on PDF bytes for exact-page re-extraction. pdfjs decodes the whole document
 * (objects + images) into memory and can balloon to many× the file size — on a small host
 * (e.g. a 1 GB free-tier VM) a large PDF OOM-kills the process. Above this we degrade to
 * approximate pages; the indexed cloud full text is still returned, so grounding still works.
 */
export const DEFAULT_PRECISE_MAX_BYTES = 20 * 1024 * 1024; // 20 MB

/**
 * Optional exact-page support for W1 `precise_pages`. Lazily imports the optional
 * `pdfjs-dist` dependency; if it is absent, the PDF is too large (`maxBytes`), or extraction
 * fails, returns null so the caller degrades to approximate pages. Never throws.
 */
export async function extractPdfPages(
  bytes: Uint8Array,
  opts: { maxBytes?: number } = {},
): Promise<string[] | null> {
  const maxBytes = opts.maxBytes ?? DEFAULT_PRECISE_MAX_BYTES;
  // Refuse before importing/parsing: a large PDF would OOM pdfjs on a small host.
  if (bytes.byteLength > maxBytes) return null;
  try {
    const { pages } = await extractReviewPages(bytes);
    return pages.map((page) => page.text);
  } catch {
    return null; // parser unavailable or extraction failed — degrade
  }
}

function normalize(s: string): string {
  return normalizeForMatch(s).toLowerCase();
}

/** 1-based page whose text contains the passage's leading window, or undefined. */
export function locatePage(pages: string[], passage: string, headChars = 60): number | undefined {
  const needle = normalize(passage).slice(0, headChars);
  if (!needle) return undefined;
  for (let i = 0; i < pages.length; i++) {
    if (normalize(pages[i]!).includes(needle)) return i + 1;
  }
  return undefined;
}
