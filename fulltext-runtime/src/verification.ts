import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { FulltextError } from './errors.js';
import { md5, normalizeDoi, sha256 } from './lib/canonical.js';
import { loadPdfjs } from './lib/pdfjs-loader.js';
import type { PdfVerification } from './domain.js';

const DOI_PATTERN = /10\.\d{4,9}\/[\w.()/:;-]+/gi;
/**
 * pdf.js often emits the slash and the suffix as separate text runs. Joining
 * those runs with a space turns `10.3724/abbs.2026078` into
 * `10.3724 / abbs.2026078`, which the strict pattern misses. This form still
 * requires a `10.` registrant and separators, so ordinary words are not glued
 * into a DOI.
 */
const SPACED_DOI = /10\.\s*\d{4,9}(?:\s*[/.:]\s*[\w():;-]+)+/gi;
const ARXIV_ID = /^(?:[a-z-]+\/\d{7}|\d{4}\.\d{4,5})(?:v\d+)?$/i;

function finite(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

/**
 * Rebuild a page's text from pdf.js items. A space is inserted only when the
 * next run sits a visible gap away; a slash that touches the previous run
 * stays attached, which is how DOIs are drawn.
 */
export function textFromPdfItems(items: readonly any[]): string {
  let out = '';
  let prev: any = null;
  for (const item of items) {
    const str = String(item?.str ?? '');
    if (!str) continue;
    if (prev) {
      const prevTransform = prev.transform;
      const transform = item.transform;
      if (!prevTransform || !transform) {
        out += ' ';
      } else {
        const x = finite(transform[4]);
        const prevX = finite(prevTransform[4]);
        const y = finite(transform[5]);
        const prevY = finite(prevTransform[5]);
        const height = finite(item.height) || finite(prev.height) || 10;
        if (x === undefined || prevX === undefined || y === undefined || prevY === undefined) {
          out += ' ';
        } else {
          const gap = x - (prevX + (finite(prev.width) || 0));
          const lineBreak = prev.hasEOL || Math.abs(y - prevY) > height * 0.5;
          if (lineBreak) out += '\n';
          else if (gap > Math.max(0.8, height * 0.15)) out += ' ';
        }
      }
    }
    out += str;
    prev = item;
  }
  return out;
}

/** DOIs in extracted text, including ones whose separators were split by spaces. */
export function doisInExtractedText(text: string): string[] {
  const found = new Set<string>();
  const add = (raw: string) => {
    const compact = raw.replace(/\s+/g, '');
    const match = compact.match(/10\.\d{4,9}\/[\w.()/:;-]+/i);
    if (!match) return;
    const doi = normalizeDoi(match[0]);
    if (/^10\.\d{4,9}\/\S+$/.test(doi)) found.add(doi);
  };
  for (const match of text.matchAll(DOI_PATTERN)) add(match[0]);
  for (const match of text.matchAll(SPACED_DOI)) add(match[0]);
  return [...found];
}

/** Strip a leading `arXiv:` and keep only well-formed ids (with optional version). */
export function normalizeArxivId(value: string | undefined): string | null {
  if (!value) return null;
  const id = value.trim().replace(/^arxiv:\s*/i, '');
  return ARXIV_ID.test(id) ? id : null;
}

/** DataCite DOI form `10.48550/arXiv.<id>` → bare arXiv id. */
export function arxivIdFromDoi(doi: string | undefined): string | null {
  if (!doi) return null;
  const match = /^10\.48550\/arxiv\.(.+)$/i.exec(normalizeDoi(doi));
  return match ? normalizeArxivId(match[1] ?? '') : null;
}

function arxivBase(id: string): string {
  return id.replace(/v\d+$/i, '');
}

/** A text hit on `arXiv:<id>` or `arxiv.org/abs/<id>` counts as the strong identifier. */
export function arxivAppearsInText(text: string, arxivId: string): boolean {
  const base = arxivBase(arxivId).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  if (!base) return false;
  const needle = `${base}(?:v\\d+)?`;
  return new RegExp(`(?:arxiv:\\s*|arxiv\\.org/abs/)${needle}\\b`, 'i').test(text);
}

function tokens(value: string): Set<string> {
  return new Set(value.toLowerCase().normalize('NFKC').replace(/[^\p{L}\p{N}]+/gu, ' ')
    .split(/\s+/u).filter((token) => token.length >= 3));
}

function lettersAndDigits(value: string): string {
  return value.toLowerCase().normalize('NFKC').replace(/[^\p{L}\p{N}]+/gu, '');
}

function titleMatches(expected: string, observed: string): boolean {
  const wanted = tokens(expected);
  const actual = tokens(observed);
  if (wanted.size && actual.size) {
    let overlap = 0;
    for (const token of wanted) if (actual.has(token)) overlap += 1;
    if (overlap / wanted.size >= 0.7) return true;
  }
  if (observed.toLowerCase().includes(expected.toLowerCase().slice(0, 40))) return true;
  // Spaces pdf.js inserts inside a word ("SGLT 2", "10.3724 / abbs") still
  // leave the title's letters in order. Require the whole title, not a short
  // fragment, so a different paper does not pass on a shared phrase.
  const want = lettersAndDigits(expected);
  return want.length >= 16 && lettersAndDigits(observed).includes(want);
}

export async function verifyPdf(
  bytes: Uint8Array,
  target: { doi: string; title: string; arxivId?: string },
): Promise<PdfVerification> {
  if (bytes.byteLength < 256 || new TextDecoder('latin1').decode(bytes.subarray(0, 8)) !== '%PDF-1.4' && !new TextDecoder('latin1').decode(bytes.subarray(0, 8)).startsWith('%PDF-')) {
    throw new FulltextError('DOWNLOAD_NOT_PDF', 'Downloaded content does not have a PDF signature.');
  }
  let pdfjs: any;
  try {
    pdfjs = await loadPdfjs();
  } catch {
    throw new FulltextError('PDF_INVALID', 'The required PDF parser is unavailable in this Fulltext MCP runtime.');
  }
  let doc: any;
  try {
    const besideModule = fileURLToPath(new URL('.', import.meta.url));
    const assetRoot = existsSync(join(besideModule, 'cmaps'))
      ? besideModule
      : dirname(createRequire(import.meta.url).resolve('pdfjs-dist/package.json'));
    const loadingTask = pdfjs.getDocument({
      // pdfjs rejects a Node Buffer (the downloader returns one) and may detach
      // the array it is given, so pass a plain Uint8Array copy.
      data: new Uint8Array(bytes),
      cMapUrl: `${join(assetRoot, 'cmaps')}/`,
      cMapPacked: true,
      standardFontDataUrl: `${join(assetRoot, 'standard_fonts')}/`,
      useSystemFonts: true,
      isEvalSupported: false,
    });
    doc = await loadingTask.promise;
  } catch {
    throw new FulltextError('PDF_INVALID', 'Downloaded bytes could not be opened as a readable PDF.');
  }
  if (!Number.isInteger(doc.numPages) || doc.numPages < 1) {
    throw new FulltextError('PDF_INVALID', 'PDF has no readable pages.');
  }
  const chunks: string[] = [];
  try {
    const metadata = await doc.getMetadata();
    const info = metadata?.info ?? {};
    chunks.push(String(info.Title ?? ''), String(info.Subject ?? ''), String(info.Keywords ?? ''));
    for (let pageNo = 1; pageNo <= doc.numPages && chunks.join(' ').length < 1_000_000; pageNo += 1) {
      const page = await doc.getPage(pageNo);
      const content = await page.getTextContent();
      chunks.push(textFromPdfItems(content.items as any[]));
    }
  } catch {
    throw new FulltextError('PDF_INVALID', 'PDF text and metadata could not be read for identity validation.');
  }
  const text = chunks.join('\n');
  const expectedDoi = normalizeDoi(target.doi);
  const foundDois = new Set(doisInExtractedText(text));
  const doiMatch = Boolean(expectedDoi) && foundDois.has(expectedDoi);
  const expectedArxiv = normalizeArxivId(target.arxivId) ?? arxivIdFromDoi(target.doi);
  const arxivMatch = Boolean(expectedArxiv && arxivAppearsInText(text, expectedArxiv));
  const identifierMatch = doiMatch || arxivMatch;
  const titleMatch = titleMatches(target.title, text);
  const level: PdfVerification['level'] = identifierMatch && titleMatch ? 'strong_identifier'
    : identifierMatch ? 'unverified'
      : titleMatch ? 'weak_title'
        : 'mismatch';
  return {
    sha256: sha256(bytes), md5: md5(bytes), bytes: bytes.byteLength, pageCount: doc.numPages,
    level, doiMatch, titleMatch, arxivMatch,
  };
}
