import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { TextItem } from 'pdfjs-dist/types/src/display/api.js';
import { loadPdfjs } from '../../lib/pdfjs-loader.js';
import { removeInlineCjkSpaces } from './match-normalization.js';
import type { PdfPage, PageCache } from './schemas.js';

export type PdfText = Omit<PageCache, 'schema_version' | 'attachment_key' | 'pages'> & { pages: PdfPage[] };

export function pdfContentHash(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function pdfAssetOptions() {
  const besideModule = fileURLToPath(new URL('.', import.meta.url));
  const root = existsSync(join(besideModule, 'cmaps'))
    ? besideModule
    : dirname(createRequire(import.meta.url).resolve('pdfjs-dist/package.json'));
  // pdfjs v6's Node factory uses fs.readFile on the concatenated path string.
  return {
    cMapUrl: `${join(root, 'cmaps')}/`,
    cMapPacked: true,
    standardFontDataUrl: `${join(root, 'standard_fonts')}/`,
  };
}

interface Line {
  text: string;
  x: number;
  right: number;
  y: number;
  height: number;
}

function collectLines(items: TextItem[]): Line[] {
  const lines: Line[] = [];
  let line: Line | undefined;
  const flush = () => {
    if (line?.text.trim()) lines.push(line);
    line = undefined;
  };

  for (const item of items) {
    if (item.str.trim()) {
      const x = item.transform[4]!;
      const y = item.transform[5]!;
      const height = Math.max(item.height, 1);
      const gap = line ? x - line.right : 0;
      // EOL is useful when present. Geometry catches unmarked line and column changes.
      if (line && (Math.abs(y - line.y) > line.height * 0.5
        || (item.dir !== 'rtl' && (gap > line.height * 3 || x < line.x - line.height)))) flush();

      if (!line) {
        line = { text: item.str, x, right: x + item.width, y, height };
      } else {
        if (gap > line.height * 0.2 && !/\s$/.test(line.text) && !/^\s/.test(item.str)) line.text += ' ';
        line.text += item.str;
        line.right = Math.max(line.right, x + item.width);
        line.height = Math.max(line.height, height);
      }
    } else if (line && item.str && !/\s$/.test(line.text)) {
      line.text += ' ';
    }
    if (item.hasEOL) flush();
  }
  flush();
  return lines;
}

/** Order a block left-to-right by column when both sides of the gutter have body lines. */
function orderColumns(lines: Line[], midpoint: number): Line[][] {
  const side = (line: Line) => line.right <= midpoint ? 'left' : line.x >= midpoint ? 'right' : 'wide';
  const left = lines.filter((line) => side(line) === 'left');
  const right = lines.filter((line) => side(line) === 'right');
  const byHeight = (a: Line, b: Line) => b.y - a.y;
  if (left.length < 2 || right.length < 2) return [lines];
  left.sort(byHeight);
  right.sort(byHeight);
  if (left[0]!.y < right.at(-1)!.y || right[0]!.y < left.at(-1)!.y) return [lines];

  const result: Line[][] = [];
  const wide = lines.filter((line) => side(line) === 'wide').sort(byHeight);
  let leftStart = 0;
  let rightStart = 0;
  for (const boundary of [...wide, undefined]) {
    let leftEnd = leftStart;
    let rightEnd = rightStart;
    while (leftEnd < left.length && (!boundary || left[leftEnd]!.y > boundary.y)) leftEnd++;
    while (rightEnd < right.length && (!boundary || right[rightEnd]!.y > boundary.y)) rightEnd++;
    if (leftEnd > leftStart) result.push(left.slice(leftStart, leftEnd));
    if (rightEnd > rightStart) result.push(right.slice(rightStart, rightEnd));
    if (boundary) result.push([boundary]);
    leftStart = leftEnd;
    rightStart = rightEnd;
  }
  return result;
}

function pageText(items: TextItem[], midpoint: number): Pick<PdfPage, 'text' | 'paragraphs'> {
  const groups = orderColumns(collectLines(items), midpoint);
  let text = '';
  const paragraphs: PdfPage['paragraphs'] = [];
  for (const lines of groups) {
    let previous: Line | undefined;
    for (const line of lines) {
      const value = removeInlineCjkSpaces(line.text).trim();
      const newParagraph = !previous || Math.abs(previous.y - line.y) > Math.max(previous.height, line.height) * 1.6
        || line.x - previous.x > line.height;
      if (newParagraph) {
        if (text) text += '\n\n';
        paragraphs.push({ index: paragraphs.length + 1, char_start: text.length, char_end: text.length });
      } else {
        text += '\n';
      }
      text += value;
      paragraphs.at(-1)!.char_end = text.length;
      previous = line;
    }
  }
  return { text, paragraphs };
}

/** A few stray glyphs (e.g. a page number) are insufficient to treat a PDF as full text. */
export function hasPageText(pages: readonly PdfPage[]): boolean {
  let count = 0;
  for (const page of pages) {
    for (const glyph of page.text) {
      if (!/[\s\uFFFD]/u.test(glyph) && ++count >= 8) return true;
    }
  }
  return false;
}

export async function extractPdfPages(bytes: Uint8Array): Promise<PdfText> {
  const content_sha256 = pdfContentHash(bytes);
  const pdfjs = await loadPdfjs();
  const loadingTask = pdfjs.getDocument({
    data: Uint8Array.from(bytes),
    ...pdfAssetOptions(),
    useSystemFonts: true,
    isEvalSupported: false,
  }) as ReturnType<typeof import('pdfjs-dist').getDocument>;
  try {
    const document = await loadingTask.promise;
    const labels = await document.getPageLabels();
    const pages: PdfPage[] = [];
    for (let page = 1; page <= document.numPages; page++) {
      const pdfPage = await document.getPage(page);
      const content = await pdfPage.getTextContent();
      const items = content.items.filter((item): item is TextItem => 'str' in item);
      pages.push({
        page,
        page_label: labels?.[page - 1]?.trim() ? labels[page - 1]! : String(page),
        ...pageText(items, (pdfPage.view[0]! + pdfPage.view[2]!) / 2),
      });
      pdfPage.cleanup();
    }
    return {
      pages,
      page_labels: pages.map((page) => page.page_label),
      content_sha256,
      text_status: hasPageText(pages) ? 'full_text' : 'no_text',
    };
  } finally {
    await loadingTask.destroy();
  }
}
