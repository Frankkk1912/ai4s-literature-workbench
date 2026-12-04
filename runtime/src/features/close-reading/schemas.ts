import { z } from 'zod';
import { attachmentKeySchema, reviewLanguageSchema, reviewLibrarySchema, reviewSlugSchema } from '../review/schemas.js';

export const hashSchema = z.string().regex(/^[0-9a-f]{64}$/u);
export const revisionSchema = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
export const textStatusSchema = z.enum(['pdf_text', 'abstract_only', 'annotations_only', 'no_text']);
export const roleSchema = z.enum(['thesis', 'method', 'result', 'limitation', 'other']);
export const unitIdSchema = z.string().regex(/^CRU-[A-Z0-9]+-\d{4}$/u);
export const quoteKindSchema = z.enum(['user_highlight', 'user_underline', 'ai_excerpt']);
const unitKindSchema = z.enum([
  ...quoteKindSchema.options, 'user_comment', 'user_note', 'user_text', 'user_image', 'user_ink', 'user_other', 'ai_synthesis',
]);
export const sectionNames = ['thesis', 'methods', 'results', 'limitations', 'other'] as const;
export const sectionsSchema = z.object({
  thesis: z.array(z.string()).max(500),
  methods: z.array(z.string()).max(500),
  results: z.array(z.string()).max(500),
  limitations: z.array(z.string()).max(500),
  other: z.array(z.string()).max(500),
}).strict();
const pageSchema = z.number().int().positive();
const offsetSchema = z.number().int().nonnegative();
const sourceSchema = z.enum(['pdf_bytes', 'abstract']);
const readSourceSchema = z.enum(['local', 'cloud']);
const annotationStateSchema = z.enum(['current', 'stale', 'removed']);

const recordSchema = z.object({
  annotation_key: attachmentKeySchema, annotation_type: z.string().optional(),
  text: z.string().optional(), comment: z.string().optional(), color: z.string().optional(),
  sort_index: z.string().optional(), is_external: z.boolean().optional(), tags: z.array(z.string()),
  page_label: z.string().optional(), position: z.unknown().optional(), version: offsetSchema,
  read_source: readSourceSchema, state: annotationStateSchema,
}).strict();
const captureSchema = z.object({
  attachment_key: attachmentKeySchema, read_source: readSourceSchema,
  authoritative_source: readSourceSchema, complete: z.boolean(),
  error: z.string().optional(), captured_at: z.string(), count: offsetSchema,
  version: offsetSchema.optional(), records: z.array(recordSchema),
}).strict();
export const snapshotSchema = z.object({ attachments: z.array(captureSchema) }).strict();
export type Snapshot = z.infer<typeof snapshotSchema>;
export type Capture = z.infer<typeof captureSchema>;
export type AnnotationRecord = z.infer<typeof recordSchema>;

export const unitSchema = z.object({
  unit_id: unitIdSchema, kind: unitKindSchema, role: roleSchema,
  source: z.enum(['user_annotation', 'ai_close_reading']),
  attachment_key: attachmentKeySchema.nullable(),
  content_sha256: hashSchema.optional(), text_source: sourceSchema.optional(),
  quote: z.string().optional(),
  quote_status: z.enum(['verified', 'unverified', 'not_found', 'ambiguous', 'not_applicable', 'cross_page_unsupported']),
  comment: z.string().optional(), claim: z.string().optional(),
  annotation_key: attachmentKeySchema.optional(), annotation_state: annotationStateSchema.optional(),
  annotation_page: pageSchema.optional(), annotation_page_label: z.string().optional(),
  page: pageSchema.optional(), page_label: z.string().optional(),
  page_source: z.enum(['exact', 'approximate', 'none', 'annotation']),
  char_start: offsetSchema.optional(), char_end: offsetSchema.optional(),
  ambiguous_location: z.literal(true).optional(), cross_page: z.literal(true).optional(),
  candidates: z.array(z.object({ page: pageSchema.optional(), snippet: z.string(), score: z.number() })).max(3).optional(),
  supports: z.array(unitIdSchema).optional(),
  support_status: z.enum(['located', 'needs_evidence']).optional(),
  imported_from: z.object({ note_key: attachmentKeySchema, unit_id: unitIdSchema }).optional(),
  promoted_in: z.array(z.object({
    library: reviewLibrarySchema, slug: reviewSlugSchema, card_id: z.string(), content_sha256: hashSchema,
  }).strict()).optional(),
}).strict();
export type Unit = z.infer<typeof unitSchema>;

export const readingSchema = z.object({
  schema_version: z.literal('1.0'), reading_id: z.string().regex(/^CR-[A-Z0-9]+-\d{4}$/u),
  revision: revisionSchema, item_key: attachmentKeySchema, library: reviewLibrarySchema,
  title: z.string(), question: z.string().optional(), lang: reviewLanguageSchema,
  text_status: textStatusSchema, text_notice: z.string().optional(),
  created_at: z.string(), updated_at: z.string(), created_by: z.enum(['agent', 'user', 'mixed']),
  primary_attachment_key: attachmentKeySchema.optional(), unit_sequence: offsetSchema, units: z.array(unitSchema),
  sections: sectionsSchema, annotations_snapshot: snapshotSchema,
}).strict();
export type Reading = z.infer<typeof readingSchema>;

export const preparedSchema = z.object({
  revision: revisionSchema, item_key: attachmentKeySchema, library: reviewLibrarySchema,
  title: z.string(), primary_attachment_key: attachmentKeySchema.optional(),
  text_status: textStatusSchema, text_notice: z.string().optional(),
  attachments: z.array(z.object({
    attachment_key: attachmentKeySchema,
    status: z.enum(['pdf_text', 'no_text', 'unreadable', 'too_large', 'extraction_failed']),
    attachment_version: offsetSchema, content_sha256: hashSchema.optional(), byte_md5: z.string().regex(/^[0-9a-f]{32}$/u).optional(),
    pages: offsetSchema.optional(),
  }).strict()),
  abstract: z.object({ text: z.string(), content_sha256: hashSchema }).strict().optional(),
  annotations_snapshot: snapshotSchema,
}).strict();
export type Prepared = z.infer<typeof preparedSchema>;

export function isQuoteKind(kind: Unit['kind']): kind is z.infer<typeof quoteKindSchema> {
  return quoteKindSchema.safeParse(kind).success;
}

export const locatorSchema = z.object({
  unit_id: unitIdSchema, kind: quoteKindSchema, attachment_key: attachmentKeySchema.nullable(),
  content_sha256: hashSchema, text_source: sourceSchema, quote: z.string().regex(/\S/u),
  page: pageSchema.optional(), char_start: offsetSchema.optional(), char_end: offsetSchema.optional(),
  annotation_key: attachmentKeySchema.optional(), annotation_page: pageSchema.optional(),
  cross_page: z.literal(true).optional(),
}).strict().refine((unit) => (unit.text_source === 'abstract') === (unit.attachment_key === null)
  && (unit.kind === 'ai_excerpt' ? unit.annotation_key === undefined : unit.attachment_key !== null && unit.annotation_key !== undefined)
  && (unit.text_source !== 'abstract' || unit.page === undefined), 'Invalid quote source or annotation identity');
export type Locator = z.infer<typeof locatorSchema>;
