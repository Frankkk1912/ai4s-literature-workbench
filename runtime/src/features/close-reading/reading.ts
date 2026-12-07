import { join } from 'node:path';
import { z } from 'zod';
import type { LibraryRef } from '../../api/web-client.js';
import type { ToolContext } from '../../registry/registry.js';
import { readReviewFile, withReviewWrite, writeReviewFile } from '../review/project.js';
import { attachmentKeySchema, reviewLanguageSchema, type PdfPage } from '../review/schemas.js';
import { locateQuote, normalizeForMatchWithOffsets, normalizeForMatch } from '../review/text-layer.js';
import { classifyAnnotations, cloudAnnotationNotice, mergeSnapshots } from './annotations.js';
import { isQuoteKind, preparedSchema, readingSchema, roleSchema, sectionNames, sectionsSchema, type Prepared, type Reading, type Unit } from './schemas.js';
import { acquireSources, preparedPages, type SourceOptions } from './sources.js';

const nonBlank = z.string().max(4_000).regex(/\S/u);
const reference = z.string().min(1).max(200);
const agentFields = { ref: reference.regex(/^[a-zA-Z0-9_-]+$/u), role: roleSchema.optional(), claim: nonBlank.optional() };
export const draftUnitSchema = z.discriminatedUnion('kind', [
  z.object({
    ...agentFields, kind: z.literal('ai_excerpt'), quote: nonBlank,
    attachment_key: attachmentKeySchema.optional(), page: z.number().int().positive().optional(),
  }).strict(),
  z.object({
    ...agentFields, kind: z.literal('ai_synthesis'), claim: nonBlank, supports: z.array(reference).min(1).max(100),
  }).strict(),
]);

export const submissionSchema = z.object({
  question: nonBlank.optional(), lang: reviewLanguageSchema.optional(),
  units: z.array(draftUnitSchema).max(200).optional(), sections: sectionsSchema.partial().optional(),
  /** replace drops prior AI units for this item; append (default) keeps them. */
  mode: z.enum(['append', 'replace']).optional(),
});
type Submission = z.infer<typeof submissionSchema>;

async function readJson<T>(path: string, schema: z.ZodType<T>) {
  const raw = await readReviewFile(path);
  return raw === undefined ? undefined : schema.parse(JSON.parse(raw));
}

export function loadReading(directory: string) {
  return readJson(join(directory, 'reading.json'), readingSchema);
}

export async function requireReading(directory: string) {
  const reading = await loadReading(directory);
  if (!reading) throw new Error('Close reading not found. Submit a prepared reading or import its Zotero note first.');
  return reading;
}

export function loadPrepared(directory: string) {
  return readJson(join(directory, 'prepared.json'), preparedSchema);
}

export async function saveReading(directory: string, reading: Reading) {
  await writeReviewFile(join(directory, 'reading.json'), JSON.stringify(readingSchema.parse(reading), null, 2) + '\n');
}

export function latestSnapshot(reading?: Reading, prepared?: Prepared) {
  return prepared && prepared.revision > (reading?.revision ?? 0) ? prepared.annotations_snapshot : reading?.annotations_snapshot;
}

export function mergePreparedSnapshot(prepared: Prepared, reading?: Reading, previous?: Prepared) {
  prepared.annotations_snapshot = mergeSnapshots(latestSnapshot(reading, previous), prepared.annotations_snapshot);
  if (prepared.text_status === 'no_text' && prepared.annotations_snapshot.attachments.some(({ records }) =>
    records.some(({ state }) => state !== 'removed'))) prepared.text_status = 'annotations_only';
}

export function annotationRef(unit: Pick<Unit, 'attachment_key' | 'annotation_key' | 'kind'>) {
  return `annotation:${unit.attachment_key}:${unit.annotation_key}:${unit.kind}`;
}

export async function prepareReading(directory: string, ctx: ToolContext, library: LibraryRef, itemKey: string, options: SourceOptions) {
  return withReviewWrite(directory, async () => {
    const [reading, previous] = await Promise.all([loadReading(directory), loadPrepared(directory)]);
    const revision = Math.max(reading?.revision ?? 0, previous?.revision ?? 0) + 1;
    const prepared = await acquireSources(directory, ctx, library, itemKey, revision, options, previous);
    mergePreparedSnapshot(prepared, reading, previous);
    await writeReviewFile(join(directory, 'prepared.json'), JSON.stringify(preparedSchema.parse(prepared)) + '\n');
    // Drop prior AI units that are not tied to a live annotation so a re-prepare
    // + resubmit path cannot silently accumulate orphans (#11).
    if (reading?.units?.some((unit) => unit.source !== 'user_annotation' && !unit.annotation_key)) {
      const kept = reading.units.filter((unit) => unit.source === 'user_annotation' || Boolean(unit.annotation_key));
      const keptIds = new Set(kept.map((unit) => unit.unit_id));
      reading.units = kept;
      for (const section of sectionNames) {
        reading.sections[section] = reading.sections[section].filter((id) => keptIds.has(id));
      }
      reading.updated_at = new Date().toISOString();
      await saveReading(directory, reading);
    }
    const { abstract, annotations_snapshot, ...summary } = prepared;
    return {
      ...summary, abstract_sha256: prepared.text_status === 'abstract_only' ? abstract?.content_sha256 : undefined,
      annotations: annotations_snapshot.attachments.map(({ records, ...capture }) => capture),
      annotation_notice: annotations_snapshot.attachments.some(({ read_source }) => read_source === 'cloud') ? cloudAnnotationNotice : undefined,
    };
  });
}

async function requirePreparation(directory: string, revision: number) {
  const prepared = await loadPrepared(directory);
  if (!prepared || prepared.revision !== revision) {
    throw new Error('Close-reading revision conflict. Run close_reading_prepare and use its current revision.');
  }
  return prepared;
}

export async function readPreparedText(directory: string, options: {
  revision: number; attachment_key?: string; page?: number; offset?: number; limit?: number;
}) {
  const prepared = await requirePreparation(directory, options.revision);
  const attachment = options.attachment_key ?? (prepared.text_status === 'abstract_only' ? null : prepared.primary_attachment_key);
  if (attachment === undefined || (attachment === null && options.page !== undefined)) {
    throw new Error('Specify a prepared PDF attachment for page numbers. Abstract text has no page numbers.');
  }
  const pages = await preparedPages(directory, prepared, attachment);
  if (!pages) throw new Error('Prepared text is unavailable for that attachment. See attachment status or run close_reading_prepare again.');
  const selected = options.page === undefined ? pages : pages.filter(({ page }) => page === options.page);
  if (!selected.length) throw new Error('Physical page is outside this attachment.');
  const paragraphs = selected.flatMap((page) => page.paragraphs.map(({ index, char_start, char_end }) => ({
    ...(attachment === null ? {} : { page: page.page, page_label: page.page_label }),
    paragraph: index, text: page.text.slice(char_start, char_end),
  })));
  const offset = options.offset ?? 0;
  const annotationUnits = classifyAnnotations(prepared.annotations_snapshot).filter((unit) =>
    unit.attachment_key === attachment && (options.page === undefined || unit.annotation_page === options.page));
  return {
    revision: options.revision, text_status: prepared.text_status, text_notice: prepared.text_notice,
    attachment_key: attachment, content_sha256: attachment === null ? prepared.abstract?.content_sha256
      : prepared.attachments.find(({ attachment_key }) => attachment_key === attachment)?.content_sha256,
    total: paragraphs.length, offset, paragraphs: paragraphs.slice(offset, offset + (options.limit ?? 20)),
    annotation_refs: annotationUnits.slice(0, 100).map(({ kind, quote, annotation_page, ...unit }) => ({
      ref: annotationRef({ ...unit, kind }), kind, quote, annotation_page,
    })),
    annotation_ref_count: annotationUnits.length,
  };
}

function pageEdge(page: PdfPage, edge: number, side: 'start' | 'end') {
  const paragraph = side === 'start' ? page.paragraphs[0] : page.paragraphs.at(-1);
  // Zotero selections can skip stand-alone running page numbers.
  const skipLabel = paragraph && page.text.slice(paragraph.char_start, paragraph.char_end).trim() === page.page_label;
  const text = skipLabel
    ? side === 'start' ? page.text.slice(paragraph.char_end) : page.text.slice(0, paragraph.char_start)
    : page.text;
  return side === 'start' ? text.slice(0, edge) : text.slice(-edge);
}

function spansPageBoundary(pages: PdfPage[], quote: string, onlyPage?: number) {
  const needle = normalizeForMatch(quote);
  if (!needle) return false;
  // Normalize enough of each edge to detect a selection straddling adjacent pages.
  const edge = Math.max(512, quote.length * 4);
  for (let index = 0; index + 1 < pages.length; index++) {
    const page = pages[index]!;
    if (onlyPage !== undefined && page.page !== onlyPage) continue;
    const left = pageEdge(page, edge, 'end');
    const right = pageEdge(pages[index + 1]!, edge, 'start');
    if (!left.trim() || !right.trim()) continue;
    const normalized = normalizeForMatchWithOffsets(`${left}\n${right}`);
    for (let i = normalized.text.indexOf(needle); i !== -1; i = normalized.text.indexOf(needle, i + 1)) {
      if (normalized.starts[i]! < left.length && normalized.ends[i + needle.length - 1]! > left.length + 1) return true;
    }
  }
  return false;
}

export function clearLocation(unit: Unit): Unit {
  return {
    ...unit, quote_status: isQuoteKind(unit.kind) ? 'unverified' : 'not_applicable',
    page: undefined, page_label: undefined, char_start: undefined, char_end: undefined,
    ambiguous_location: undefined, candidates: undefined,
    page_source: unit.annotation_page || unit.annotation_page_label ? 'annotation' : 'none',
  };
}

export function verifier(directory: string, prepared: Prepared) {
  const pageCache = new Map<string | null, Promise<PdfPage[] | undefined>>();
  return async (unit: Unit, page?: number): Promise<Unit> => {
    const base = clearLocation(unit);
    if (prepared.text_status === 'abstract_only') base.page_source = 'none';
    if (!unit.quote || !isQuoteKind(unit.kind) || unit.annotation_state === 'removed') return base;
    const attachment = unit.attachment_key;
    const source = attachment === null ? prepared.abstract : prepared.attachments.find(({ attachment_key }) => attachment_key === attachment);
    const hash = source?.content_sha256;
    const text_source = attachment === null ? 'abstract' : 'pdf_bytes';
    if (unit.imported_from && unit.content_sha256 !== hash) return base;
    const bound: Unit = hash ? { ...base, content_sha256: hash, text_source } : base;
    if (unit.cross_page) return { ...bound, quote_status: 'cross_page_unsupported' };
    if (!hash) return base;
    if (!pageCache.has(attachment)) pageCache.set(attachment, preparedPages(directory, prepared, attachment));
    const pages = await pageCache.get(attachment);
    if (!pages) return bound;
    const preferred = attachment === null ? undefined : unit.annotation_page ?? page;
    const options = { detectAmbiguity: true, includeUnscoredCandidates: true, allowShortText: attachment === null };
    const scoped = preferred === undefined ? undefined : locateQuote(pages, unit.quote, { ...options, onlyPage: preferred });
    // A match on the physical page disambiguates repetitions elsewhere in the same PDF.
    if (preferred !== undefined && spansPageBoundary(pages, unit.quote, preferred)) {
      return { ...bound, quote_status: 'cross_page_unsupported' };
    }
    const match = scoped?.found ? scoped : locateQuote(pages, unit.quote, options);
    if (match.found && match.ambiguous_location) {
      return { ...bound, quote_status: 'ambiguous', ambiguous_location: true };
    }
    if (match.found) {
      return {
        ...bound, quote_status: 'verified', page_source: attachment === null ? 'none' : 'exact',
        ...(attachment === null ? {} : { page: match.page, page_label: match.page_label }),
        char_start: match.char_start, char_end: match.char_end,
      };
    }
    if (attachment !== null && spansPageBoundary(pages, unit.quote)) return { ...bound, quote_status: 'cross_page_unsupported' };
    return {
      ...bound, quote_status: 'not_found', candidates: match.candidates.map(({ page, text, score }) => ({
        ...(attachment === null ? {} : { page }), snippet: text.slice(0, 320), score,
      })),
    };
  };
}

export function updateSupport(unit: Unit, byId: Map<string, Unit>, status: Reading['text_status']): Unit {
  if (unit.kind !== 'ai_synthesis') return unit;
  const supports = unit.supports?.map((id) => byId.get(id));
  const located = supports?.length && supports.every((support) =>
    support && isQuoteKind(support.kind) && support.quote_status === 'verified');
  return {
    ...unit, support_status: located ? 'located' : 'needs_evidence',
    text_source: status === 'abstract_only' ? 'abstract' : undefined,
  };
}

export async function assembleReading(
  directory: string,
  prepared: Prepared,
  previous?: Reading,
  options: { replaceAiUnits?: boolean } = {},
) {
  const verify = verifier(directory, prepared);
  const oldUnits = (previous?.units ?? []).filter((unit) =>
    options.replaceAiUnits ? unit.source === 'user_annotation' || Boolean(unit.annotation_key) : true,
  );
  let sequence = previous?.unit_sequence ?? 0;
  const newId = () => {
    if (++sequence > 9_999) throw new Error('Close-reading unit ID limit reached.');
    return `CRU-${prepared.item_key}-${String(sequence).padStart(4, '0')}`;
  };
  const reserveId = (id: string) => {
    sequence = Math.max(sequence, Number(id.slice(-4)));
    return id;
  };
  const oldAnnotations = new Map(oldUnits.filter(({ annotation_key }) => annotation_key).map((unit) => [annotationRef(unit), unit]));
  const annotationUnits = classifyAnnotations(prepared.annotations_snapshot);
  const present = new Set(annotationUnits.map(annotationRef));
  const capturedAnnotations = new Set(annotationUnits.map((unit) => `${unit.attachment_key}:${unit.annotation_key}`));
  const units: Unit[] = [];
  for (const old of oldUnits) {
    if (old.annotation_key && (present.has(annotationRef(old)) ||
        capturedAnnotations.has(`${old.attachment_key}:${old.annotation_key}`))) continue;
    const currentHash = old.attachment_key === null ? prepared.abstract?.content_sha256
      : prepared.attachments.find(({ attachment_key }) => attachment_key === old.attachment_key)?.content_sha256;
    units.push(await verify(old, old.content_sha256 === currentHash ? old.page : undefined));
  }
  for (const annotation of annotationUnits) {
    const old = oldAnnotations.get(annotationRef(annotation));
    units.push(await verify({
      ...annotation, unit_id: old?.unit_id ?? newId(), role: old?.role ?? annotation.role,
      promoted_in: old?.quote === annotation.quote ? old?.promoted_in : undefined,
      content_sha256: old?.quote === annotation.quote ? old?.content_sha256 : undefined,
      text_source: old?.quote === annotation.quote ? old?.text_source : undefined,
    }));
  }
  const now = new Date().toISOString();
  const text_status = prepared.text_status === 'no_text'
      && units.some((unit) => unit.source === 'user_annotation' && unit.annotation_state !== 'removed')
    ? 'annotations_only' : prepared.text_status;
  const reading: Reading = {
    schema_version: '1.0', reading_id: previous?.reading_id ?? `CR-${prepared.item_key}-0001`,
    revision: prepared.revision, item_key: prepared.item_key, library: prepared.library,
    title: prepared.title, question: previous?.question, lang: previous?.lang ?? 'en',
    text_status, text_notice: prepared.text_notice, created_at: previous?.created_at ?? now, updated_at: now,
    created_by: 'mixed', primary_attachment_key: prepared.primary_attachment_key,
    unit_sequence: sequence, units, annotations_snapshot: prepared.annotations_snapshot,
    sections: previous?.sections ?? { thesis: [], methods: [], results: [], limitations: [], other: [] },
  };
  const finalize = async () => {
    const byId = new Map(reading.units.map((unit) => [unit.unit_id, unit]));
    reading.units = reading.units.map((unit) => updateSupport(unit, byId, reading.text_status));
    reading.unit_sequence = sequence;
    const sources = new Set(reading.units.map(({ source }) => source));
    reading.created_by = sources.size > 1 ? 'mixed' : sources.has('user_annotation') ? 'user' : 'agent';
    for (const section of sectionNames) reading.sections[section] = reading.sections[section].filter((id) => byId.has(id));
    await saveReading(directory, reading);
    return reading;
  };
  return { reading, newId, reserveId, verify, finalize };
}

export async function submitReading(directory: string, revision: number, draft: Submission) {
  return withReviewWrite(directory, async () => {
    const prepared = await requirePreparation(directory, revision);
    const previous = await loadReading(directory);
    if (previous && previous.revision >= revision) {
      throw new Error(
        'Close-reading revision conflict. Prepare a new revision and resubmit all units.',
      );
    }
    const submitted = draft.units ?? [];
    if (submitted.length && (prepared.text_status === 'no_text' || prepared.text_status === 'annotations_only')) {
      throw new Error('No PDF text or abstract is available for AI excerpts or synthesis.');
    }
    const { reading, newId, verify, finalize } = await assembleReading(directory, prepared, previous, {
      replaceAiUnits: draft.mode === 'replace',
    });
    const refs = new Map<string, string>();
    for (const unit of reading.units) {
      refs.set(unit.unit_id, unit.unit_id);
      if (unit.annotation_key) refs.set(annotationRef(unit), unit.unit_id);
    }
    for (const entry of submitted) {
      if (refs.has(entry.ref)) throw new Error(`Duplicate close-reading reference ${entry.ref}.`);
      refs.set(entry.ref, newId());
    }
    const resolve = (ref: string) => {
      const id = refs.get(ref);
      if (!id) throw new Error(`Unknown close-reading unit reference ${ref}.`);
      return id;
    };
    for (const entry of submitted) {
      if (entry.kind !== 'ai_excerpt') continue;
      const attachment = entry.attachment_key ?? null;
      if (prepared.text_status === 'abstract_only' && (attachment !== null || entry.page !== undefined)) {
        throw new Error('仅有摘要: excerpts must target the abstract without a PDF attachment or page.');
      }
      if (prepared.text_status === 'pdf_text' && !prepared.attachments.some((source) =>
        source.attachment_key === attachment && source.status === 'pdf_text')) {
        throw new Error('AI excerpts require an explicit attachment_key with prepared PDF text.');
      }
      reading.units.push(await verify({
        unit_id: resolve(entry.ref), kind: entry.kind, source: 'ai_close_reading', role: entry.role ?? 'other',
        attachment_key: attachment, quote: entry.quote, claim: entry.claim, quote_status: 'unverified', page_source: 'none',
      }, entry.page));
    }
    const byId = new Map(reading.units.map((unit) => [unit.unit_id, unit]));
    for (const entry of submitted) {
      if (entry.kind !== 'ai_synthesis') continue;
      const unit = updateSupport({
        unit_id: resolve(entry.ref), kind: entry.kind, role: entry.role ?? 'other', source: 'ai_close_reading',
        attachment_key: null, claim: entry.claim, supports: [...new Set(entry.supports.map(resolve))],
        quote_status: 'not_applicable', page_source: 'none',
      }, byId, reading.text_status);
      if (unit.support_status !== 'located') throw new Error(`Synthesis ${entry.ref} requires verified quote units in supports.`);
      reading.units.push(unit);
    }
    for (const section of sectionNames) {
      const members = draft.sections?.[section];
      if (members) reading.sections[section] = [...new Set(members.map(resolve))];
    }
    reading.question = draft.question ?? reading.question;
    reading.lang = draft.lang ?? reading.lang;
    return finalize();
  });
}
