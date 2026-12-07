import { ZodError } from 'zod';
import { loadReviewCorpus } from '../review/corpus.js';
import { evidenceSourceProblem, meetsEvidenceQuoteMinimum } from '../review/evidence-store.js';
import { dehyphenateLineBreaks, normalizeForMatch } from '../review/match-normalization.js';
import { loadReviewProject } from '../review/project.js';
import { sameLibrary } from './notes.js';
import { quoteForPromotion } from './promote.js';
import { loadReading } from './reading.js';
import { sectionNames, type Reading } from './schemas.js';
import { readingDirectory } from './sources.js';

interface Filters {
  item_keys?: string[];
  section?: (typeof sectionNames)[number];
  query?: string;
  limit?: number;
  offset?: number;
  item_offset?: number;
}

export async function listCloseReadingPassages(dataDir: string, directory: string, filters: Filters) {
  const project = await loadReviewProject(directory);
  const corpus = await loadReviewCorpus(directory, project);
  const itemKeys = filters.item_keys && new Set(filters.item_keys);
  const query = filters.query && normalizeForMatch(filters.query).toLowerCase();
  const offset = filters.offset ?? 0;
  const limit = filters.limit ?? 8;
  const item_offset = filters.item_offset ?? 0;
  const candidates = [];
  const items = [];
  let total = 0;
  let item_total = 0;
  let reading_count = 0;
  for (const entry of corpus.entries) {
    const { item_key, title } = entry;
    if (itemKeys && !itemKeys.has(item_key)) continue;
    let reading: Reading | undefined;
    let reading_status: 'available' | 'missing' | 'invalid' = 'missing';
    try {
      reading = await loadReading(readingDirectory(dataDir, project.library, item_key));
      if (reading && (reading.item_key !== item_key || !sameLibrary(reading.library, project.library))) {
        reading = undefined;
        reading_status = 'invalid';
      } else if (reading) {
        reading_status = 'available';
      }
    } catch (error) {
      if (!(error instanceof SyntaxError || error instanceof ZodError)) throw error;
      reading_status = 'invalid';
    }
    const itemIndex = item_total++;
    if (itemIndex >= item_offset && items.length < 30) {
      items.push({
        item_key, title, reading_status, reading_text_status: reading?.text_status,
        corpus_text_status: entry.text_status,
        pdf_status: entry.attachment_key ? 'present' : entry.notes.includes('missing_pdf') ? 'missing' : 'unknown',
        text_notice: reading?.text_status === 'abstract_only' || entry.text_status === 'abstract_only' ? '仅有摘要' : undefined,
      });
    }
    if (!reading) continue;
    reading_count++;
    const sectionsByName = sectionNames.map((section) => ({ section, ids: new Set(reading.sections[section]) }));
    for (const unit of reading.units) {
      const candidate = quoteForPromotion(unit);
      if (!candidate || evidenceSourceProblem(entry, candidate.source)) continue;
      const normalized = normalizeForMatch(candidate.quote);
      if (!meetsEvidenceQuoteMinimum(normalized) || (query && !normalized.toLowerCase().includes(query))) continue;
      const sections = sectionsByName.filter(({ ids }) => ids.has(unit.unit_id)).map(({ section }) => section);
      if (!sections.length) sections.push('other');
      if (filters.section && !sections.includes(filters.section)) continue;
      const index = total++;
      if (index < offset || candidates.length >= limit) continue;
      const { unit_id, kind, quote_status, annotation_key, annotation_state, page_label, page_source, char_start, char_end } = unit;
      const abstractOnly = candidate.source.text_source === 'abstract';
      candidates.push({
        item_key, title, unit_id, revision: reading.revision, kind, sections,
        // Return de-hyphenated text so pasted quotes are not truncated at PDF end-of-line hyphens (#12).
        quote: dehyphenateLineBreaks(candidate.quote), quote_status,
        ...candidate.source, annotation_key, annotation_state, page_label, page_source, char_start, char_end,
        support_tier: abstractOnly ? 'abstract' : 'full_text', text_notice: abstractOnly ? '仅有摘要' : undefined,
      });
    }
  }
  return { library: project.library, candidates, total, offset, items, item_total, item_offset, reading_count };
}
