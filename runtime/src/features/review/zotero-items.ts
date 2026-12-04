import type { LibraryRef, ListResult } from '../../api/web-client.js';
import type { ToolContext } from '../../registry/registry.js';
import { attachmentKeySchema } from './schemas.js';

const PAGE_SIZE = 100;

export async function* zoteroPages(list: (page: { start: number; limit: number }) => Promise<ListResult>) {
  let start = 0;
  const seenPages = new Set<string>();
  // A desktop API without Total-Results still needs the next request after a full page.
  while (true) {
    const page = await list({ start, limit: PAGE_SIZE });
    if (!page.data.length && start < page.totalResults) throw new Error('Incomplete Zotero listing');
    if (page.data.length) {
      const boundary = JSON.stringify([itemKey(page.data[0]), itemKey(page.data.at(-1))]);
      if (seenPages.has(boundary)) throw new Error('Zotero repeated a page while paginating');
      seenPages.add(boundary);
    }
    yield* page.data;
    start += page.data.length;
    if (page.data.length < PAGE_SIZE && start >= page.totalResults) return;
  }
}

export function itemData(item: any): Record<string, unknown> {
  return item?.data ?? item ?? {};
}

export function itemKey(item: any): string {
  return attachmentKeySchema.parse(item?.key ?? itemData(item).key);
}

export function field(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined;
}

export function pubmedId(csl: Record<string, unknown>, data: Record<string, unknown>): string | undefined {
  return String(csl.PMID ?? data.PMID ?? data.pmid ?? '').match(/^\d+$/u)?.[0]
    ?? field(data.extra)?.match(/^\s*PMID\s*:\s*(\d+)\b/imu)?.[1];
}

export function itemVersion(item: any): number {
  const version = item?.version ?? itemData(item).version;
  return typeof version === 'number' && Number.isSafeInteger(version) && version >= 0 ? version : 0;
}

export function literatureItem(item: any): boolean {
  const data = itemData(item);
  return typeof data.itemType === 'string' && Boolean(data.itemType) && !data.deleted
    && !['attachment', 'note', 'annotation'].includes(data.itemType);
}

export interface ReviewAttachment {
  key: string;
  size?: number;
  data: Record<string, unknown>;
}

export async function listReviewPdfs(router: ToolContext['router'], library: LibraryRef, parentKey: string) {
  const pdfs = new Map<string, ReviewAttachment>();
  for await (const child of zoteroPages((page) => router.getItemChildren(parentKey, { library, ...page }))) {
    const data = itemData(child);
    // Same PDF MIME preference as zotero_get_fulltext, limited to file attachments
    // as in zotero_fulltext_context. Links to external URLs do not supply bytes.
    if (data.itemType !== 'attachment' || data.deleted || data.linkMode === 'linked_url'
        || field(data.contentType)?.toLowerCase().split(';')[0]?.trim() !== 'application/pdf') continue;
    const key = itemKey(child);
    const size = child?.links?.enclosure?.length ?? child?.data?.links?.enclosure?.length;
    pdfs.set(key, { key, data, size: typeof size === 'number' && size > 0 ? size : undefined });
  }
  // Stable even if Zotero changes the order of children between calls.
  return [...pdfs.values()].sort((a, b) => (b.size ?? 0) - (a.size ?? 0) || a.key.localeCompare(b.key, 'en'));
}

export async function listAttachmentAnnotations(
  router: ToolContext['router'],
  library: LibraryRef,
  attachmentKey: string,
) {
  const key = attachmentKeySchema.parse(attachmentKey);
  const annotations = new Map<string, {
    item_key: string;
    annotation_type?: string;
    text?: string;
    comment?: string;
    page_label?: string;
    position?: unknown;
  }>();
  for await (const child of zoteroPages((page) => router.getItemChildren(key, {
    library, itemType: 'annotation', ...page,
  }))) {
    const data = itemData(child);
    if (data.itemType !== 'annotation' || data.deleted || data.parentItem !== key) continue;
    const annotationKey = itemKey(child);
    annotations.set(annotationKey, {
      item_key: annotationKey,
      annotation_type: field(data.annotationType),
      text: field(data.annotationText),
      comment: field(data.annotationComment),
      page_label: field(data.annotationPageLabel),
      position: data.annotationPosition,
    });
  }
  return [...annotations.values()];
}
