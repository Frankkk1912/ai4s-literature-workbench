import { z } from 'zod';
import { INVALID_STYLE, normalizeStyleId } from '../citation/styles.js';

const schemaVersion = z.literal('1.0');
const sha256 = z.string().regex(/^[a-f0-9]{64}$/i);
export const attachmentKeySchema = z.string().regex(/^[A-Z0-9]+$/);
export const reviewSlugSchema = z.string().max(100).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);
const nonBlank = z.string().regex(/\S/);
export const reviewLanguageSchema = z.enum(['en', 'zh', 'mixed']);
export const reviewCitationStyleSchema = z.string().trim()
  .refine((name) => normalizeStyleId(name) !== undefined, INVALID_STYLE);
export const claimTypeSchema = z.enum(['finding', 'mechanism', 'method', 'clinical', 'contradiction', 'limitation']);
export const supportTierSchema = z.enum(['full_text', 'abstract']);
export const createdBySchema = z.enum(['agent', 'user']);
const datetime = z.string().datetime({ offset: true });
const positiveInt = z.number().int().positive();
const nonnegativeInt = z.number().int().nonnegative();
export const reviewLibrarySchema = z.object({
  type: z.enum(['user', 'group']),
  id: nonnegativeInt.max(Number.MAX_SAFE_INTEGER),
}).strict().refine(({ type, id }) => id > 0 || type === 'user', {
  path: ['id'], message: 'Library ID 0 is reserved for the desktop personal library',
});

const characterRange = {
  char_start: nonnegativeInt,
  char_end: nonnegativeInt,
};
const orderedRange = (range: { char_start: number; char_end: number }) => range.char_end >= range.char_start;

export const evidenceCardSchema = z.object({
  schema_version: schemaVersion,
  card_id: z.string().regex(/^EC-[A-Z0-9]+-\d{4}$/),
  item_key: attachmentKeySchema,
  attachment_key: attachmentKeySchema.nullable(),
  content_sha256: sha256,
  quote: nonBlank,
  quote_norm_sha256: sha256,
  ...characterRange,
  page: positiveInt.nullable(),
  page_label: nonBlank.nullable(),
  page_source: z.enum(['exact', 'approximate', 'none']),
  paragraph: positiveInt,
  ambiguous_location: z.boolean().optional(),
  section: z.string(),
  claim: nonBlank,
  claim_type: claimTypeSchema,
  support_tier: supportTierSchema,
  lang: reviewLanguageSchema,
  created_at: datetime,
  created_by: createdBySchema,
  updated_at: datetime.optional(),
  deleted_at: datetime.optional(),
}).strict()
  .refine(orderedRange, { path: ['char_end'], message: 'char_end must be at least char_start' })
  .refine((card) => card.page_source !== 'exact'
    || (card.attachment_key !== null && card.page !== null && card.page_label !== null), {
    path: ['page_source'], message: 'Exact locations require an attachment, physical page and label',
  })
  .refine((card) => card.page_source !== 'none' || (card.page === null && card.page_label === null), {
    path: ['page_source'], message: 'Unpaginated locations cannot carry a page or label',
  })
  .refine((card) => card.card_id.startsWith(`EC-${card.item_key}-`) && !card.card_id.endsWith('-0000'), {
    path: ['card_id'], message: 'card_id must contain item_key and a sequence from 0001 to 9999',
  });

export const reviewProjectSchema = z.object({
  schema_version: schemaVersion,
  slug: reviewSlugSchema,
  question: nonBlank,
  language: reviewLanguageSchema,
  library: reviewLibrarySchema,
  scope: z.object({
    collection_key: attachmentKeySchema.nullable(),
    include_subcollections: z.boolean(),
    item_keys: z.array(attachmentKeySchema),
  }).strict(),
  citation: z.object({ style: nonBlank, locale: nonBlank }).strict(),
  created_at: datetime,
}).strict();

export const corpusEntrySchema = z.object({
  schema_version: schemaVersion,
  item_key: attachmentKeySchema,
  item_version: nonnegativeInt,
  title: nonBlank,
  doi: nonBlank.nullable(),
  pmid: nonBlank.nullable().optional(),
  attachment_key: attachmentKeySchema.nullable(),
  text_status: z.enum(['full_text', 'abstract_only', 'no_text']),
  text_source: z.enum(['zotero_cloud_fulltext', 'pdf_bytes', 'local_ft_cache']).nullable(),
  content_sha256: sha256.nullable(),
  pages: nonnegativeInt,
  page_labels: z.array(nonBlank),
  lang: reviewLanguageSchema,
  notes: z.array(z.string()),
  page_mapping: z.enum(['exact', 'approximate', 'none']).optional(),
  abstract_text: nonBlank.optional(),
  other_attachment_keys: z.array(attachmentKeySchema).optional(),
  annotations_count: nonnegativeInt.optional(),
  indexed_pages: positiveInt.optional(),
}).strict().refine((entry) => !entry.page_labels.length || entry.page_labels.length === entry.pages, {
  path: ['page_labels'], message: 'Expected one label per page when labels are known',
});

export const reviewCorpusSchema = z.object({
  schema_version: schemaVersion,
  project_sha256: sha256.optional(),
  entries: z.array(corpusEntrySchema),
}).strict();

export const unpaginatedTextSchema = z.object({
  schema_version: schemaVersion,
  attachment_key: attachmentKeySchema,
  content_sha256: sha256,
  text: nonBlank,
}).strict();

const paragraphSchema = z.object({ index: positiveInt, ...characterRange }).strict();
const pdfPageSchema = z.object({
  page: positiveInt,
  page_label: nonBlank,
  text: z.string(),
  paragraphs: z.array(paragraphSchema),
}).strict().refine((page) => page.paragraphs.every((p, i) =>
  p.index === i + 1 && p.char_start >= (page.paragraphs[i - 1]?.char_end ?? 0)
    && p.char_end > p.char_start && p.char_end <= page.text.length), {
  path: ['paragraphs'], message: 'Expected ordered, non-overlapping paragraph ranges within the page text',
});

export const pageCacheSchema = z.object({
  schema_version: schemaVersion,
  attachment_key: attachmentKeySchema,
  content_sha256: sha256,
  text_status: z.enum(['full_text', 'no_text']),
  page_labels: z.array(nonBlank),
  pages: z.array(pdfPageSchema).nonempty(),
}).strict().refine((cache) => cache.page_labels.length === cache.pages.length
  && cache.pages.every((page, i) => page.page === i + 1 && page.page_label === cache.page_labels[i]), {
  path: ['pages'], message: 'Expected physical pages in order with matching page labels',
});

const goldQuoteSchema = z.object({
  quote: nonBlank,
  page: positiveInt,
  page_label: nonBlank,
  paragraph: positiveInt,
}).strict();

const goldTextPdfSchema = z.object({
  expect: z.literal('full_text'),
  quotes: z.array(goldQuoteSchema).length(5),
}).strict();

export const goldFixtureSchema = z.object({
  schema_version: schemaVersion,
  fixtures: z.object({
    'en-single-column.pdf': goldTextPdfSchema,
    'en-two-column.pdf': goldTextPdfSchema,
    'zh-cid.pdf': goldTextPdfSchema,
    'scanned-image-only.pdf': z.object({ expect: z.literal('no_text') }).strict(),
  }).strict(),
}).strict();

export type EvidenceCard = z.infer<typeof evidenceCardSchema>;
export type ReviewProject = z.infer<typeof reviewProjectSchema>;
export type CorpusEntry = z.infer<typeof corpusEntrySchema>;
export type PdfPage = z.infer<typeof pdfPageSchema>;
export type PageCache = z.infer<typeof pageCacheSchema>;
export type GoldFixture = z.infer<typeof goldFixtureSchema>;

export const parseEvidenceCard = (input: unknown) => evidenceCardSchema.safeParse(input);
export const parseReviewProject = (input: unknown) => reviewProjectSchema.safeParse(input);
export const parseCorpusEntry = (input: unknown) => corpusEntrySchema.safeParse(input);
export const parsePageCache = (input: unknown) => pageCacheSchema.safeParse(input);
export const parseGoldFixture = (input: unknown) => goldFixtureSchema.safeParse(input);
