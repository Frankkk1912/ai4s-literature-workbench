import { join } from 'node:path';
import type { CorpusEntry, PdfPage } from './schemas.js';
import { parsePageCache, unpaginatedTextSchema } from './schemas.js';
import { readReviewFile, textHash, writeReviewFile } from './project.js';

function sourcePath(directory: string, subdir: 'pages' | 'text', key: string, hash: string) {
  return join(directory, subdir, `${key}.${hash}.json`);
}

export async function storeUnpaginatedText(directory: string, attachmentKey: string, text: string): Promise<string> {
  const hash = textHash(text);
  const file = unpaginatedTextSchema.parse({
    schema_version: '1.0', attachment_key: attachmentKey, content_sha256: hash, text,
  });
  await writeReviewFile(sourcePath(directory, 'text', attachmentKey, hash), JSON.stringify(file) + '\n');
  return hash;
}

export function unpaginatedPage(text: string): PdfPage {
  // This page is internal to M1's locator. The corpus mapping policy controls
  // all public page values; offsets here refer to the unsplit source text.
  const paragraphs: PdfPage['paragraphs'] = [];
  let start = 0;
  const addParagraph = (end: number) => {
    const raw = text.slice(start, end);
    if (raw.trim()) paragraphs.push({
      index: paragraphs.length + 1,
      char_start: end - raw.trimStart().length,
      char_end: start + raw.trimEnd().length,
    });
  };
  for (const boundary of text.matchAll(/\r?\n[^\S\r\n]*\r?\n/gu)) {
    addParagraph(boundary.index);
    start = boundary.index + boundary[0].length;
  }
  addParagraph(text.length);
  return { page: 1, page_label: '1', text, paragraphs };
}

async function readCache(directory: string, entry: CorpusEntry): Promise<PdfPage[] | undefined> {
  const key = entry.attachment_key;
  const hash = entry.content_sha256;
  if (!key || !hash) return;
  const exact = entry.page_mapping === 'exact' || (entry.page_mapping === undefined && entry.text_source === 'pdf_bytes');
  const raw = await readReviewFile(sourcePath(directory, exact ? 'pages' : 'text', key, hash));
  if (raw === undefined) return;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (exact) {
      const cached = parsePageCache(parsed);
      if (cached.success && cached.data.attachment_key === key && cached.data.content_sha256 === hash
          && cached.data.text_status === entry.text_status
          && cached.data.pages.length === entry.pages
          && cached.data.page_labels.every((label, index) => label === entry.page_labels[index])) {
        return cached.data.pages;
      }
    } else {
      const cached = unpaginatedTextSchema.safeParse(parsed);
      if (cached.success && cached.data.attachment_key === key && cached.data.content_sha256 === hash
          && textHash(cached.data.text) === hash) return [unpaginatedPage(cached.data.text)];
    }
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
  }
}

export async function loadCorpusPages(directory: string, entry: CorpusEntry): Promise<PdfPage[] | undefined> {
  if (entry.text_status === 'abstract_only') {
    if (entry.abstract_text && textHash(entry.abstract_text) === entry.content_sha256) {
      return [unpaginatedPage(entry.abstract_text)];
    }
    return;
  }
  return readCache(directory, entry);
}
