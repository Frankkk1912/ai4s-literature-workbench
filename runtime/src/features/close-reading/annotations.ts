import type { LibraryRef } from '../../api/web-client.js';
import type { ToolContext } from '../../registry/registry.js';
import { annotationPage } from '../review/annotations.js';
import { attachmentAnnotation, type ReviewAttachment, zoteroPages } from '../review/zotero-items.js';
import type { AnnotationRecord, Capture, Snapshot, Unit } from './schemas.js';

const ANNOTATION_LIMIT = 5_000;

export async function captureAnnotations(ctx: ToolContext, library: LibraryRef, pdf: ReviewAttachment): Promise<Capture> {
  const primary = ctx.router.defaultLibrary();
  const personal = library.type === 'user' && (library.id === 0 || library.id === primary.id);
  const captured_at = new Date().toISOString();
  let source: Capture['read_source'] | undefined;
  let error: string | undefined;
  const records = new Map<string, AnnotationRecord>();
  try {
    for await (const child of zoteroPages(async (page) => {
      const result = await ctx.router.getItemChildren(pdf.key, {
        library, ...page, itemType: 'annotation', sort: 'dateAdded', direction: 'asc', preferLocal: true,
      });
      if (source && source !== result.source) throw new Error('annotation_source_changed_during_pagination');
      source = result.source;
      return result;
    })) {
      const annotation = attachmentAnnotation(child, pdf.key);
      if (!annotation) continue;
      if (records.size >= ANNOTATION_LIMIT && !records.has(annotation.item_key)) {
        error = 'annotation_capture_limit_reached';
        break;
      }
      const { item_key: annotation_key, ...data } = annotation;
      records.set(annotation_key, { ...data, annotation_key, read_source: source!, state: 'current' });
    }
  } catch (cause) {
    const status = (cause as { status?: number } | undefined)?.status;
    error = cause instanceof Error && cause.message === 'annotation_source_changed_during_pagination'
      ? cause.message : status ? `annotation_read_failed_http_${status}` : 'annotation_read_failed_or_incomplete';
  }
  const read_source = source ?? (personal && ctx.capabilities.localApi ? 'local' : 'cloud');
  return {
    attachment_key: pdf.key, version: pdf.version, captured_at,
    read_source, authoritative_source: read_source,
    complete: !error, error, count: records.size, records: sortedRecords([...records.values()]),
  };
}

function sortedRecords(records: AnnotationRecord[]) {
  return records.sort((a, b) => {
    return (annotationPage(a.position) ?? Infinity) - (annotationPage(b.position) ?? Infinity)
      || (a.sort_index ?? '').localeCompare(b.sort_index ?? '', 'en')
      || a.annotation_key.localeCompare(b.annotation_key, 'en');
  });
}

export function mergeSnapshots(previous: Snapshot | undefined, fresh: Snapshot): Snapshot {
  const former = new Map(previous?.attachments.map((capture) => [capture.attachment_key, capture]));
  const attachments = fresh.attachments.map((capture) => {
    const old = former.get(capture.attachment_key);
    former.delete(capture.attachment_key);
    const next = new Map(capture.records.map((record) => [record.annotation_key, record]));
    const degraded = capture.read_source === 'cloud' && old?.authoritative_source === 'local';
    const complete = capture.complete && !degraded;
    for (const prior of old?.records ?? []) {
      const record = next.get(prior.annotation_key);
      if (record && !(record.read_source === 'cloud' && prior.read_source === 'local')) continue;
      const state = prior.state === 'removed' || (!record && complete && capture.read_source === prior.read_source)
        ? 'removed' : 'stale';
      next.set(prior.annotation_key, { ...prior, state });
    }
    return {
      ...capture, complete, authoritative_source: degraded ? 'local' as const : capture.authoritative_source, error: capture.error ?? (degraded ? 'annotation_source_degraded_to_cloud' : undefined),
      records: sortedRecords([...next.values()]),
    };
  });
  for (const prior of former.values()) {
    attachments.push({
      ...prior, complete: false, count: 0, error: 'attachment_not_listed',
      captured_at: new Date().toISOString(),
      records: prior.records.map((record) => ({ ...record, state: record.state === 'removed' ? 'removed' : 'stale' })),
    });
  }
  return { attachments };
}

type ClassifiedUnit = Omit<Unit, 'unit_id'>;

function crossPage(position: unknown): true | undefined {
  if (typeof position === 'string') {
    try { position = JSON.parse(position); } catch { return; }
  }
  const next = (position as { nextPageRects?: unknown } | null)?.nextPageRects;
  return Array.isArray(next) && next.length > 0 ? true : undefined;
}

export function classifyAnnotations(snapshot: Snapshot): ClassifiedUnit[] {
  const units: ClassifiedUnit[] = [];
  for (const capture of snapshot.attachments) {
    for (const record of capture.records) {
      const annotation_page = annotationPage(record.position) ?? undefined;
      const base = {
        source: 'user_annotation', role: 'other', attachment_key: capture.attachment_key,
        annotation_key: record.annotation_key, annotation_state: record.state,
        annotation_page, annotation_page_label: record.page_label,
        page_source: annotation_page || record.page_label ? 'annotation' : 'none',
      } as const;
      switch (record.annotation_type) {
        case 'highlight':
        case 'underline':
          units.push({
            ...base, kind: record.annotation_type === 'highlight' ? 'user_highlight' : 'user_underline',
            quote: record.text, quote_status: 'unverified', cross_page: crossPage(record.position),
          });
          if (record.comment) units.push({ ...base, kind: 'user_comment', comment: record.comment, quote_status: 'not_applicable' });
          break;
        default: {
          const type = record.annotation_type;
          const kind: Unit['kind'] = type === 'note' || type === 'text' || type === 'image' || type === 'ink' ? `user_${type}` : 'user_other';
          units.push({ ...base, kind, comment: record.comment ?? record.text, quote_status: 'not_applicable' });
        }
      }
    }
  }
  return units;
}

export const cloudAnnotationNotice = 'Cloud reads can omit unsynced Zotero annotations.';
