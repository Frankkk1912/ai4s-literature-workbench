/**
 * Zotero-facing name for a full-text PDF attachment.
 * The private exchange store stays hash-addressed (`artifacts/<sha256>.pdf`).
 * This name is only the attachment item's `filename`.
 *
 * Shape: `<FirstAuthorLastName>-<Year>-<ShortTitle>.pdf`.
 * Missing pieces are omitted. When author, year, and title are all empty,
 * the name falls back to the DOI, then the item key, then the artifact hash.
 * The result is at most 100 characters and uses characters that are legal on Windows.
 */

const MAX_FILENAME_LENGTH = 100;
const EXTENSION = '.pdf';
const MAX_STEM = MAX_FILENAME_LENGTH - EXTENSION.length;
const MAX_AUTHOR = 40;
const MAX_TITLE = 60;
const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

export interface ZoteroAttachmentNameInput {
  creators?: unknown;
  date?: unknown;
  title?: unknown;
  doi?: unknown;
  itemKey?: unknown;
  sha256?: unknown;
}

function sanitizeSegment(value: unknown): string {
  return String(value ?? '')
    .normalize('NFKC')
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/[^\p{L}\p{N}]+/gu, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '');
}

function clip(value: string, max: number): string {
  if (max <= 0 || !value) return '';
  if (value.length <= max) return value;
  return value.slice(0, max).replace(/-+$/g, '');
}

function isWindowsReserved(stem: string): boolean {
  return WINDOWS_RESERVED.test(stem);
}

function yearFrom(date: unknown): string {
  const match = String(date ?? '').match(/(?:^|[^0-9])([12]\d{3})(?![0-9])/);
  return match?.[1] ?? '';
}

function creatorLabel(creator: Record<string, unknown>): string {
  const last = String(creator.lastName ?? creator.last_name ?? '').trim();
  const name = String(creator.name ?? '').trim();
  return sanitizeSegment(last || name);
}

function firstAuthorLastName(creators: unknown): string {
  if (!Array.isArray(creators)) return '';
  const records = creators.filter((value): value is Record<string, unknown> =>
    Boolean(value) && typeof value === 'object');
  const authors = records.filter((creator) => String(creator.creatorType ?? 'author') === 'author');
  for (const creator of (authors.length ? authors : records)) {
    const label = creatorLabel(creator);
    if (label) return label;
  }
  return '';
}

function normalizeDoi(value: unknown): string {
  return String(value ?? '')
    .trim()
    .replace(/^https?:\/\/(?:dx\.)?doi\.org\//i, '')
    .replace(/^doi:\s*/i, '')
    .replace(/[\s.]+$/u, '');
}

function fallbackStem(input: ZoteroAttachmentNameInput): string {
  const doi = sanitizeSegment(normalizeDoi(input.doi));
  if (doi && !isWindowsReserved(doi)) return doi;
  const itemKey = sanitizeSegment(input.itemKey);
  if (itemKey && !isWindowsReserved(itemKey)) return itemKey;
  const hash = String(input.sha256 ?? '').trim().toLowerCase();
  if (/^[a-f0-9]{64}$/.test(hash)) return hash;
  return 'attachment';
}

function finish(stem: string, input: ZoteroAttachmentNameInput): string {
  let safe = clip(stem, MAX_STEM);
  if (!safe || isWindowsReserved(safe)) safe = clip(fallbackStem(input), MAX_STEM);
  if (!safe || isWindowsReserved(safe)) safe = 'attachment';
  return `${safe}${EXTENSION}`;
}

export function zoteroAttachmentFilename(input: ZoteroAttachmentNameInput): string {
  const author = clip(firstAuthorLastName(input.creators), MAX_AUTHOR);
  const year = yearFrom(input.date);
  const title = sanitizeSegment(input.title);
  const prefix = [author, year].filter(Boolean);
  const prefixText = prefix.join('-');
  const separator = prefixText && title ? 1 : 0;
  const room = MAX_STEM - prefixText.length - separator;
  const shortTitle = room > 0 ? clip(title, Math.min(MAX_TITLE, room)) : '';
  const readable = [...prefix, shortTitle].filter(Boolean).join('-');
  return finish(readable, input);
}
