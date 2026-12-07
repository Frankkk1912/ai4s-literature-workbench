import { approxPage } from '../fulltext/passages.js';
import { BM25Index } from '../search/bm25.js';
import { chunkWithOffsets } from '../search/chunker.js';
import { loadReviewCorpus } from './corpus.js';
import { loadCorpusPages } from './corpus-text.js';
import { loadReviewProject } from './project.js';
import type { CorpusEntry } from './schemas.js';
import { normalizeForMatch, pageOffsets } from './text-layer.js';

/** Expand a chunk so review_passages snippets end on sentence punctuation (#24). */
export function expandToSentenceBoundary(paragraph: string, start: number, end: number) {
  let from = start;
  let to = end;
  while (from > 0 && !/[.!?。！？\n]/.test(paragraph[from - 1]!)) from--;
  while (from < to && /\s/.test(paragraph[from]!)) from++;
  while (to < paragraph.length && !/[.!?。！？]/.test(paragraph[to - 1]!)) to++;
  if (to < paragraph.length && /[.!?。！？]/.test(paragraph[to]!)) to++;
  return { start: from, end: to, text: paragraph.slice(from, to) };
}

export function reviewPageLocation(
  entry: CorpusEntry,
  location: { page: number; page_label: string; char_start: number; paragraph: number },
  totalChars: number,
) {
  const paragraph = location.paragraph;
  if (entry.text_status === 'abstract_only') {
    return { page: null, page_label: null, page_source: 'none' as const, paragraph };
  }
  if (entry.text_source === 'pdf_bytes') {
    return { page: location.page, page_label: location.page_label, page_source: 'exact' as const, paragraph };
  }
  return {
    page: approxPage(location.char_start, totalChars, entry.indexed_pages ?? entry.pages) ?? null,
    page_label: null,
    page_source: 'approximate' as const,
    paragraph,
  };
}

export async function searchReviewPassages(directory: string, query: string, limit = 8, itemKeys?: string[]) {
  const project = await loadReviewProject(directory);
  const corpus = await loadReviewCorpus(directory, project);
  const selected = itemKeys ? new Set(itemKeys) : undefined;
  const missing_cache: string[] = [];
  const index = new BM25Index();
  const passages: Array<ReturnType<typeof reviewPageLocation> & {
    item_key: string;
    attachment_key: string | null;
    support_tier: 'full_text' | 'abstract';
    char_start: number;
    char_end: number;
    snippet: string;
  }> = [];
  for (const entry of corpus.entries) {
    if (entry.text_status === 'no_text' || (selected && !selected.has(entry.item_key))) continue;
    const pages = await loadCorpusPages(directory, entry);
    if (!pages) {
      missing_cache.push(entry.item_key);
      continue;
    }
    for (const { page, offset } of pageOffsets(pages)) {
      const paragraphs = page.paragraphs.length ? page.paragraphs : [{ index: 1, char_start: 0, char_end: page.text.length }];
      for (const p of paragraphs) {
        const paragraph = page.text.slice(p.char_start, p.char_end);
        for (const chunk of chunkWithOffsets(paragraph)) {
          const expanded = expandToSentenceBoundary(paragraph, chunk.start, chunk.end);
          const char_start = offset + p.char_start + expanded.start;
          index.addDoc(String(passages.length), normalizeForMatch(expanded.text));
          passages.push({
            item_key: entry.item_key,
            attachment_key: entry.text_status === 'full_text' ? entry.attachment_key : null,
            support_tier: entry.text_status === 'full_text' ? 'full_text' as const : 'abstract' as const,
            ...reviewPageLocation(entry, { page: page.page, page_label: page.page_label, char_start, paragraph: p.index }, page.text.length),
            char_start,
            char_end: offset + p.char_start + expanded.end,
            snippet: expanded.text,
          });
        }
      }
    }
  }
  return {
    passages: index.search(normalizeForMatch(query), Math.min(Math.max(limit, 1), 30)).map(({ id, score }) => ({
      ...passages[Number(id)]!, score,
    })),
    missing_cache: missing_cache.slice(0, 50),
    missing_cache_count: missing_cache.length,
  };
}
