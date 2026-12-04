import type { ToolContext } from '../../registry/registry.js';
import { loadReviewCorpus } from './corpus.js';
import { normalizeForMatch } from './match-normalization.js';
import { loadReviewProject } from './project.js';
import { listAttachmentAnnotations } from './zotero-items.js';

export function annotationPage(position: unknown): number | null {
  if (typeof position === 'string') {
    try {
      position = JSON.parse(position);
    } catch {
      return null;
    }
  }
  const pageIndex = (position as { pageIndex?: unknown } | null)?.pageIndex;
  return typeof pageIndex === 'number' && Number.isSafeInteger(pageIndex) && pageIndex >= 0
    && pageIndex < Number.MAX_SAFE_INTEGER ? pageIndex + 1 : null;
}

export async function listReviewHighlights(
  directory: string,
  router: ToolContext['router'],
  options: { item_keys?: string[]; query?: string; limit?: number; offset?: number },
) {
  const project = await loadReviewProject(directory);
  const corpus = await loadReviewCorpus(directory, project);
  const itemKeys = options.item_keys && new Set(options.item_keys);
  const query = options.query && normalizeForMatch(options.query).toLowerCase();
  const candidates = [];
  const unavailable = [];
  const offset = options.offset ?? 0;
  const limit = options.limit ?? 8;
  let total = 0;
  for (const item of corpus.entries) {
    if (itemKeys && !itemKeys.has(item.item_key)) continue;
    const attachments = new Set([item.attachment_key, ...(item.other_attachment_keys ?? [])]);
    for (const attachment_key of attachments) {
      if (!attachment_key) continue;
      try {
        const annotations = await listAttachmentAnnotations(router, project.library, attachment_key);
        for (const annotation of annotations.sort((a, b) => a.item_key.localeCompare(b.item_key, 'en'))) {
          if (annotation.annotation_type !== 'highlight' || !annotation.text) continue;
          if (query && !normalizeForMatch(annotation.text).toLowerCase().includes(query)) continue;
          const index = total++;
          if (index < offset || candidates.length >= limit) continue;
          const page = annotationPage(annotation.position);
          const corpus_source = attachment_key === item.attachment_key && item.text_status === 'full_text';
          candidates.push({
            item_key: item.item_key, attachment_key, annotation_key: annotation.item_key, quote: annotation.text,
            comment: annotation.comment ?? null, page,
            page_label: annotation.page_label ?? (corpus_source && page ? item.page_labels[page - 1] : undefined) ?? null,
            corpus_source,
          });
        }
      } catch {
        unavailable.push({ item_key: item.item_key, attachment_key });
      }
    }
  }
  return { candidates, total, offset, unavailable };
}
