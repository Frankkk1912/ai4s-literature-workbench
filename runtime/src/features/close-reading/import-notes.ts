import type { LibraryRef } from '../../api/web-client.js';
import type { ToolContext } from '../../registry/registry.js';
import { withReviewWrite } from '../review/project.js';
import { findManagedNote, parseReadingNote } from './note-html.js';
import { annotationRef, assembleReading, clearLocation, loadPrepared, loadReading, mergePreparedSnapshot } from './reading.js';
import { acquireSources, preparedPages, type SourceOptions } from './sources.js';
import type { Locator, Prepared, Unit } from './schemas.js';

async function sourceProblem(directory: string, prepared: Prepared, locator: Locator) {
  const { attachment_key, content_sha256 } = locator;
  if (attachment_key === null) {
    if (!prepared.abstract) return 'abstract_missing';
    if (prepared.abstract.content_sha256 !== content_sha256) return 'text_hash_mismatch';
  } else {
    const source = prepared.attachments.find((attachment) => attachment.attachment_key === attachment_key);
    if (!source) return 'attachment_missing';
    if (source.content_sha256 && source.content_sha256 !== content_sha256) return 'text_hash_mismatch';
    if (source.status !== 'pdf_text') return `attachment_text_${source.status}`;
  }
  if (!await preparedPages(directory, prepared, attachment_key)) return 'target_text_unavailable';
}

export async function importReadingNote(
  directory: string, ctx: ToolContext, library: LibraryRef, itemKey: string, options: SourceOptions,
) {
  return withReviewWrite(directory, async () => {
    const note = await findManagedNote(itemKey,
      () => ctx.router.getItem(itemKey, { library }),
      (page) => ctx.router.getItemChildren(itemKey, { ...page, library, itemType: 'note', includeTrashed: true }));
    if (!note) throw new Error('No synced AI4S-CloseReading child note was found for this item.');
    const document = parseReadingNote(note.html, itemKey);
    const [previous, oldPreparation] = await Promise.all([loadReading(directory), loadPrepared(directory)]);
    const revision = Math.max(previous?.revision ?? 0, oldPreparation?.revision ?? 0, document.revision) + 1;
    const prepared = await acquireSources(directory, ctx, library, itemKey, revision, options, oldPreparation);
    mergePreparedSnapshot(prepared, previous, oldPreparation);
    const { reading, newId, reserveId, verify, finalize } = await assembleReading(directory, prepared, previous);
    const results = [];
    const checkedSources = new Map<string, Promise<string | undefined>>();
    for (const locator of document.locators) reserveId(locator.unit_id);
    const used = new Set(reading.units.map(({ unit_id }) => unit_id));
    for (const locator of document.locators) {
      const candidate = reading.units.find((unit) => locator.annotation_key
        ? annotationRef(unit) === annotationRef(locator)
        : (unit.imported_from?.note_key === note.key && unit.imported_from.unit_id === locator.unit_id)
          || (unit.unit_id === locator.unit_id && unit.kind === locator.kind && unit.quote === locator.quote
            && unit.attachment_key === locator.attachment_key && unit.content_sha256 === locator.content_sha256));
      const key = `${locator.attachment_key}:${locator.content_sha256}`;
      if (!checkedSources.has(key)) checkedSources.set(key, sourceProblem(directory, prepared, locator));
      const reason = await checkedSources.get(key);
      const reserved = Number(locator.unit_id.slice(-4)) <= (previous?.unit_sequence ?? 0);
      const unit_id = candidate?.unit_id ?? (reserved || used.has(locator.unit_id) ? newId() : locator.unit_id);
      const { page, ...source } = locator;
      const unit: Unit = {
        ...candidate, ...source, unit_id, source: locator.annotation_key ? 'user_annotation' : 'ai_close_reading',
        role: candidate?.role ?? 'other', quote_status: 'unverified', page_source: 'none',
        imported_from: { note_key: note.key, unit_id: locator.unit_id },
        promoted_in: candidate?.quote === locator.quote ? candidate.promoted_in : undefined,
      };
      const imported = reason ? clearLocation(unit) : await verify(unit, page);
      if (prepared.text_status === 'abstract_only') imported.page_source = 'none';
      if (candidate?.annotation_state === 'current' && candidate.quote !== locator.quote) {
        results.push({ note_unit_id: locator.unit_id, unit_id, status: 'rejected', reason: 'annotation_text_differs_from_live_zotero' });
        continue;
      }
      const index = candidate ? reading.units.indexOf(candidate) : -1;
      if (index === -1) reading.units.push(imported);
      else reading.units[index] = imported;
      used.add(unit_id);
      results.push({
        note_unit_id: locator.unit_id, unit_id,
        status: imported.quote_status === 'verified' ? 'verified' : 'rejected',
        reason: reason ?? (imported.quote_status === 'verified' ? undefined : imported.quote_status),
      });
    }
    if (reading.text_status === 'no_text' && reading.units.some(({ source }) => source === 'user_annotation')) {
      reading.text_status = 'annotations_only';
    }
    await finalize();
    const verified_count = results.filter(({ status }) => status === 'verified').length;
    const rejected_count = results.length - verified_count;
    return {
      status: rejected_count === 0 ? 'imported' : verified_count ? 'partial' : 'rejected',
      verified_count, rejected_count, note_key: note.key, note_revision: document.revision, revision: reading.revision,
      text_status: reading.text_status, text_notice: reading.text_notice, results, reading,
    };
  });
}
