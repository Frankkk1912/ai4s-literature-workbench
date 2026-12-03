import { describe, expect, it } from 'vitest';
import {
  parseCorpusEntry, parseEvidenceCard, parseGoldFixture, parsePageCache, parseReviewProject,
} from '../../../src/features/review/schemas.js';

const hash = '0123456789abcdef'.repeat(4);
const created_at = '2026-11-18T00:00:00Z';
const card = {
  schema_version: '1.0',
  card_id: 'EC-ABCD1234-0001',
  item_key: 'ABCD1234',
  attachment_key: 'XYZW4567',
  content_sha256: hash,
  quote: 'Surface frost persisted after the cooling cycle.',
  quote_norm_sha256: hash,
  char_start: 10,
  char_end: 58,
  page: 2,
  page_label: '1188',
  page_source: 'exact',
  paragraph: 2,
  section: 'Results',
  claim: 'The tiles remained frosted after cooling.',
  claim_type: 'finding',
  support_tier: 'full_text',
  lang: 'en',
  created_at,
  created_by: 'agent',
};

describe('EvidenceCard', () => {
  it('parses a complete card', () => {
    expect(parseEvidenceCard(card)).toEqual({ success: true, data: card });
  });

  it.each([
    { card_id: 'EC-ABCD1234-1' },
    { card_id: 'EC-ABCD1234-0000' },
    { card_id: 'EC-OTHERKEY-0001' },
    { item_key: 'ABCD1234\n' },
    { claim_type: 'other' },
    { page_source: 'guessed' },
    { support_tier: 'search_record' },
    { created_by: 'bot' },
    { lang: 'eng' },
    { char_end: 9 },
    { char_start: -1 },
    { page: 0 },
    { paragraph: 0 },
    { quote_norm_sha256: 'z'.repeat(64) },
    { content_sha256: hash.slice(1) },
    { quote: '' },
    { claim: ' \n\t' },
    { schema_version: undefined },
    { created_at: '2026-11-18' },
    { unknown: true },
  ])('rejects invalid fields %j', (change) => {
    expect(parseEvidenceCard({ ...card, ...change }).success).toBe(false);
  });
});

describe('review files', () => {
  it('validates the scope, citation, and schema version of a project', () => {
    const project = {
      schema_version: '1.0',
      slug: 'gel-salt',
      question: 'Do the gels form a salt rim?',
      language: 'en',
      library: { type: 'group', id: 400 },
      scope: { collection_key: null, include_subcollections: false, item_keys: [card.item_key] },
      citation: { style: 'vancouver', locale: 'en-US' },
      created_at,
    };
    expect(parseReviewProject(project).success).toBe(true);
    expect(parseReviewProject({ ...project, slug: '../invalid' }).success).toBe(false);
    expect(parseReviewProject({ ...project, library: { type: 'other', id: 400 } }).success).toBe(false);
  });

  it('validates corpus entries with and without PDF metadata', () => {
    const record = {
      schema_version: '1.0', item_key: card.item_key, item_version: 1, title: 'Synthetic gel report',
      doi: null, attachment_key: null, text_status: 'abstract_only', text_source: null, content_sha256: null,
      pages: 0, page_labels: [], lang: 'mixed', notes: [],
    };
    expect(parseCorpusEntry(record).success).toBe(true);
    const fullText = {
      ...record, attachment_key: card.attachment_key, text_status: 'full_text', text_source: 'pdf_bytes',
      content_sha256: hash, pages: 1, page_labels: ['1187'],
    };
    expect(parseCorpusEntry(fullText).success).toBe(true);
    expect(parseCorpusEntry({ ...fullText, pages: 2 }).success).toBe(false);
  });

  it('checks cache page labels, page ordering and paragraph bounds', () => {
    const page = {
      page: 1, page_label: '1187', text: 'Synthetic page.',
      paragraphs: [{ index: 1, char_start: 0, char_end: 15 }],
    };
    const cache = {
      schema_version: '1.0', attachment_key: card.attachment_key, content_sha256: hash,
      text_status: 'full_text', page_labels: ['1187'], pages: [page],
    };
    expect(parsePageCache(cache).success).toBe(true);
    expect(parsePageCache({ ...cache, page_labels: ['1'] }).success).toBe(false);
    expect(parsePageCache({ ...cache, pages: [{ ...page, page: 2 }] }).success).toBe(false);
    expect(parsePageCache({
      ...cache, pages: [{ ...page, paragraphs: [{ index: 1, char_start: 0, char_end: 16 }] }],
    }).success).toBe(false);
  });

  it('rejects gold sets with fewer than five quotes per text PDF', () => {
    const fixture = { expect: 'full_text', quotes: [{ quote: card.quote, page: 1, page_label: '1', paragraph: 1 }] };
    expect(parseGoldFixture({
      schema_version: '1.0',
      fixtures: {
        'en-single-column.pdf': fixture,
        'en-two-column.pdf': fixture,
        'zh-cid.pdf': fixture,
        'scanned-image-only.pdf': { expect: 'no_text' },
      },
    }).success).toBe(false);
  });
});
