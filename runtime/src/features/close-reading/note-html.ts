import type { ListResult } from '../../api/web-client.js';
import { createNoteKey, escapeNoteText, normalizeNote } from '../review/notes-plan.js';
import { itemData, itemKey, itemVersion, literatureItem, zoteroPages } from '../review/zotero-items.js';
import { isQuoteKind, locatorSchema, sectionNames, textStatusSchema, type Locator, type Reading, type Unit } from './schemas.js';

export const noteMarker = (itemKey: string) => `[AI4S-CloseReading-Note:v1:${itemKey}]`;
export const managedNoteKey = (itemKey: string) => createNoteKey(noteMarker(itemKey));
export class NoteConflict extends Error {}

const MARKER = /<p(?:\s[^>]*)?>\s*(\[AI4S-CloseReading-Note:v1:[A-Z0-9]+\])\s*<\/p>/gu;

export async function findManagedNote(
  parentKey: string, getParent: () => Promise<unknown>,
  listNotes: (page: { start: number; limit: number }) => Promise<ListResult>,
) {
  const parent = await getParent().catch((error: unknown) => {
    if ((error as { status?: number } | undefined)?.status === 404) return undefined;
    throw error;
  });
  if (!literatureItem(parent)) {
    throw new NoteConflict('The parent item is missing or trashed in the target Zotero library. Sync a desktop-only parent before cloud writeback.');
  }
  let found: { key: string; version: number; html: string } | undefined;
  for await (const child of zoteroPages(listNotes)) {
    const { itemType, parentItem, note, deleted } = itemData(child);
    if (itemType !== 'note' || parentItem !== parentKey || typeof note !== 'string') continue;
    const html = normalizeNote(note, true);
    const markers = [...html.matchAll(MARKER)];
    if (!markers.some((match) => match[1] === noteMarker(parentKey))) continue;
    if (deleted) throw new NoteConflict('A managed close-reading note is in the Zotero trash.');
    if (found || markers.length > 1 || /<p(?:\s[^>]*)?>\s*\[AI4S-Evidence-Note:v1:/u.test(html)) {
      throw new NoteConflict('Duplicate or mixed managed note markers.');
    }
    const version = itemVersion(child);
    if (!version) throw new NoteConflict('The managed note has no usable Zotero version.');
    found = { key: itemKey(child), version, html: note };
  }
  return found;
}

const labels: Record<Unit['kind'], string> = {
  user_highlight: 'Highlight', user_underline: 'Underline', user_comment: 'User comment',
  user_note: 'Sticky note', user_text: 'User-added text', user_image: 'Image annotation', user_ink: 'Ink annotation',
  user_other: 'Other annotation', ai_excerpt: 'Excerpt', ai_synthesis: 'Synthesis',
};

function renderLocator(unit: Unit) {
  if (!isQuoteKind(unit.kind) || !unit.quote || !unit.content_sha256 || !unit.text_source
      || unit.annotation_state === 'removed') return [];
  const fields = [
    unit.unit_id, unit.kind, unit.attachment_key ?? 'abstract', unit.content_sha256,
    unit.page ?? '-', unit.char_start ?? '-', unit.char_end ?? '-',
    unit.annotation_key ?? '-', unit.annotation_page ?? '-', unit.cross_page ? 'cross' : '-',
  ];
  return [`<p>[AI4S-CloseReading-Quote:v1:${fields.join(':')}]</p>`];
}

export function renderReadingNote(reading: Reading) {
  const byId = new Map(reading.units.map((unit) => [unit.unit_id, unit]));
  const rendered = new Set<string>();
  const unitHtml = (id: string) => {
    const unit = byId.get(id);
    if (!unit || rendered.has(id)) return [];
    rendered.add(id);
    const capture = reading.annotations_snapshot.attachments.find(({ attachment_key }) => attachment_key === unit.attachment_key);
    const color = capture?.records.find(({ annotation_key }) => annotation_key === unit.annotation_key)?.color;
    const details = [
      unit.unit_id, unit.attachment_key ?? (unit.text_source === 'abstract' ? 'Abstract' : undefined),
      color, unit.quote ? unit.quote_status : undefined,
      unit.annotation_page ? `Annotation page ${unit.annotation_page_label ?? unit.annotation_page} (physical ${unit.annotation_page})`
        : unit.annotation_page_label ? `Annotation label ${unit.annotation_page_label}` : undefined,
      unit.page ? `Verified page ${unit.page_label ?? unit.page} (physical ${unit.page})` : undefined,
      unit.annotation_state === 'current' ? undefined : unit.annotation_state,
    ].filter(Boolean).join(' · ');
    return [
      `<p><strong>${labels[unit.kind]}</strong> (${escapeNoteText(details)})</p>`,
      ...(unit.quote ? [
        `<p><strong>Quote:</strong> ${escapeNoteText(unit.quote)}</p>`, ...renderLocator(unit),
      ] : []),
      ...(unit.comment ? [`<p><strong>Comment:</strong> ${escapeNoteText(unit.comment)}</p>`] : []),
      ...(unit.claim ? [`<p><strong>Claim:</strong> ${escapeNoteText(unit.claim)}</p>`] : []),
      ...(unit.supports?.length ? [
        `<p>Supporting quotes (${unit.support_status === 'located' ? 'located; interpretation for reader review' : 'need verification'}): ${unit.supports.join(', ')}${unit.text_source === 'abstract' ? ' · 仅有摘要' : ''}</p>`,
      ] : []),
    ];
  };
  const headings = { thesis: 'Thesis', methods: 'Methods', results: 'Results', limitations: 'Limitations', other: 'Other' };
  return [
    '<h1>AI4S-CloseReading</h1>', `<p>${noteMarker(reading.item_key)}</p>`,
    `<p><strong>${escapeNoteText(reading.title)}</strong> · Revision ${reading.revision}</p>`,
    ...(reading.question ? [`<p>${escapeNoteText(reading.question)}</p>`] : []),
    ...(reading.text_status === 'abstract_only' ? ['<p><strong>仅有摘要 · Abstract only</strong></p>'] : []),
    ...(reading.text_status === 'annotations_only' ? ['<p><strong>Annotations only</strong></p>'] : []),
    ...(reading.text_status === 'no_text' ? ['<p><strong>No readable text</strong></p>'] : []),
    `<p>[AI4S-CloseReading-Document:v1:${reading.reading_id}:${reading.revision}:${reading.text_status}]</p>`,
    ...sectionNames.flatMap((section) => {
      const content = reading.sections[section].filter((id) => byId.get(id)?.source === 'ai_close_reading').flatMap(unitHtml);
      return content.length ? [`<h2>${headings[section]}</h2>`, ...content] : [];
    }),
    ...headingWithContent('Other reading units', reading.units.filter((unit) => unit.source === 'ai_close_reading').flatMap(({ unit_id }) => unitHtml(unit_id))),
    ...headingWithContent('User highlights and annotations', reading.units.filter((unit) => unit.source === 'user_annotation').flatMap(({ unit_id }) => unitHtml(unit_id))),
  ].join('\n');
}

function headingWithContent(heading: string, content: string[]) {
  return content.length ? [`<h2>${heading}</h2>`, ...content] : [];
}

function decodeQuote(html: string) {
  return html.replace(/<br\s*\/?>/giu, '\n').replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos|nbsp);/giu, (entity, value: string) => {
    const named: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00a0' };
    if (!value.startsWith('#')) return named[value.toLowerCase()] ?? entity;
    const hex = value[1]?.toLowerCase() === 'x';
    const code = parseInt(value.slice(hex ? 2 : 1), hex ? 16 : 10);
    return code <= 0x10ffff ? String.fromCodePoint(code) : entity;
  });
}

export function parseReadingNote(html: string, itemKey: string) {
  const normalized = normalizeNote(html, true);
  if (![...normalized.matchAll(MARKER)].some((match) => match[1] === noteMarker(itemKey))) {
    throw new Error('The close-reading note has no matching item marker.');
  }
  const documents = [...normalized.matchAll(/<p(?:\s[^>]*)?>\s*\[AI4S-CloseReading-Document:v1:(CR-[A-Z0-9]+-\d{4}):(\d+):([a-z_]+)\]\s*<\/p>/gu)];
  if (documents.length !== 1 || !documents[0]![1]!.startsWith(`CR-${itemKey}-`)) {
    throw new Error('The close-reading note is missing its versioned document locator.');
  }
  const [, reading_id, rawRevision, rawStatus] = documents[0]!;
  const revision = Number(rawRevision);
  if (!Number.isSafeInteger(revision) || revision < 1) throw new Error('Invalid close-reading note revision.');
  const text_status = textStatusSchema.parse(rawStatus);
  const paragraphs = [...normalized.matchAll(/<p(?:\s[^>]*)?>([\s\S]*?)<\/p>/gu)].map((match) => match[1]!);
  const locators: Locator[] = [];
  const seen = new Set<string>();
  const seenAnnotations = new Set<string>();
  for (const [index, paragraph] of paragraphs.entries()) {
    if (!paragraph.trim().startsWith('[AI4S-CloseReading-Quote:')) continue;
    const marker = /^\[AI4S-CloseReading-Quote:v1:([^\]]+)\]$/u.exec(paragraph.trim());
    const fields = marker?.[1]?.split(':');
    const quote = /^<(strong|b)>Quote:<\/\1> ([\s\S]*)$/iu.exec(paragraphs[index - 1] ?? '')?.[2];
    if (fields?.length !== 10 || quote === undefined || /<(?!br\s*\/?>)/iu.test(quote)) {
      throw new Error('A close-reading quote locator is invalid or its adjacent quote is missing.');
    }
    const [unit_id, kind, identity, hash, page, start, end, annotation, annotationPage, cross] = fields;
    const number = (value: string | undefined) => value === '-' ? undefined : /^\d+$/u.test(value ?? '') ? Number(value) : NaN;
    const result = locatorSchema.parse({
      unit_id, kind, attachment_key: identity === 'abstract' ? null : identity,
      content_sha256: hash, text_source: identity === 'abstract' ? 'abstract' : 'pdf_bytes',
      quote: decodeQuote(quote), page: number(page), char_start: number(start), char_end: number(end),
      annotation_key: annotation === '-' ? undefined : annotation, annotation_page: number(annotationPage),
      cross_page: cross === '-' ? undefined : cross === 'cross' ? true : cross,
    });
    const annotationIdentity = `${result.attachment_key}:${result.annotation_key}:${result.kind}`;
    if (!result.unit_id.startsWith(`CRU-${itemKey}-`) || result.unit_id.endsWith('-0000') || seen.has(result.unit_id)
        || (result.annotation_key && seenAnnotations.has(annotationIdentity))) {
      throw new Error('Invalid or duplicate unit identity in close-reading note.');
    }
    seen.add(result.unit_id);
    if (result.annotation_key) seenAnnotations.add(annotationIdentity);
    locators.push(result);
  }
  return { reading_id, revision, text_status, locators };
}
