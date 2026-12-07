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
  const unavailable: Array<{
    item_key: string;
    attachment_key?: string | null;
    annotation_count?: number;
    reason: string;
  }> = [];
  const corpus_text_unavailable: Array<{
    item_key: string;
    attachment_key: string | null;
    annotation_count: number;
    reason: 'corpus_text_unavailable';
  }> = [];
  const offset = options.offset ?? 0;
  const limit = options.limit ?? 8;
  let total = 0;

  if (itemKeys) {
    for (const key of itemKeys) {
      if (!corpus.entries.some((entry) => entry.item_key === key)) {
        unavailable.push({ item_key: key, reason: 'not_in_corpus' });
      }
    }
  }

  for (const item of corpus.entries) {
    if (itemKeys && !itemKeys.has(item.item_key)) continue;
    const attachments = [...new Set([item.attachment_key, ...(item.other_attachment_keys ?? [])])]
      .filter((key): key is string => Boolean(key));
    if (!attachments.length) {
      unavailable.push({
        item_key: item.item_key,
        attachment_key: null,
        annotation_count: item.annotations_count ?? 0,
        reason: 'no_pdf_attachment',
      });
      continue;
    }

    let itemAnnotationCount = 0;
    let listedAny = false;
    for (const attachment_key of attachments) {
      try {
        const annotations = await listAttachmentAnnotations(router, project.library, attachment_key);
        listedAny = true;
        for (const annotation of annotations.sort((a, b) => a.item_key.localeCompare(b.item_key, 'en'))) {
          if (annotation.annotation_type !== 'highlight' || !annotation.text) continue;
          if (query && !normalizeForMatch(annotation.text).toLowerCase().includes(query)) continue;
          itemAnnotationCount += 1;
          const index = total++;
          if (index < offset || candidates.length >= limit) continue;
          // Annotations come from Zotero and do not require corpus text; mark whether
          // the attachment is the current full-text corpus source so callers can decide.
          const corpus_source = attachment_key === item.attachment_key && item.text_status === 'full_text';
          const page = annotationPage(annotation.position);
          candidates.push({
            item_key: item.item_key, attachment_key, annotation_key: annotation.item_key, quote: annotation.text,
            comment: annotation.comment ?? null, page,
            page_label: annotation.page_label ?? (corpus_source && page ? item.page_labels[page - 1] : undefined) ?? null,
            corpus_source,
          });
        }
      } catch {
        unavailable.push({
          item_key: item.item_key,
          attachment_key,
          reason: 'annotation_lookup_failed',
        });
      }
    }

    if (listedAny && itemAnnotationCount === 0 && (item.annotations_count ?? 0) > 0) {
      unavailable.push({
        item_key: item.item_key,
        attachment_key: item.attachment_key,
        annotation_count: item.annotations_count,
        reason: 'no_highlight_text',
      });
    } else if (listedAny && itemAnnotationCount > 0 && item.text_status !== 'full_text') {
      corpus_text_unavailable.push({
        item_key: item.item_key,
        attachment_key: item.attachment_key,
        annotation_count: itemAnnotationCount,
        reason: 'corpus_text_unavailable',
      });
    }
  }

  return {
    candidates,
    total,
    offset,
    unavailable,
    corpus_text_unavailable,
    annotations_applied: true,
    annotations_skipped_reason: null as string | null,
  };
}
