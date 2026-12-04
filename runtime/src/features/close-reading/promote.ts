import type { LibraryRef } from '../../api/web-client.js';
import { z } from 'zod';
import { addReviewEvidence, evidenceDraftSchema } from '../review/evidence-store.js';
import { reviewDirectory, withReviewWrite } from '../review/project.js';
import { sameLibrary } from './notes.js';
import { requireReading, saveReading } from './reading.js';
import { isQuoteKind, unitIdSchema } from './schemas.js';

type EvidenceResult = Awaited<ReturnType<typeof addReviewEvidence>>['results'][number];
type PromotionResult = { unit_id: string } & EvidenceResult;

export const promotionSchema = evidenceDraftSchema.pick({ claim: true, claim_type: true, section: true })
  .extend({ unit_id: unitIdSchema });
type Promotion = z.infer<typeof promotionSchema>;

export async function promoteReading(
  directory: string, dataDir: string, library: LibraryRef, slug: string, promotions: Promotion[],
) {
  return withReviewWrite(directory, async () => {
    const reading = await requireReading(directory);
    const byId = new Map(reading.units.map((unit) => [unit.unit_id, unit]));
    const eligible = promotions.flatMap(({ unit_id, ...draft }, index) => {
      const unit = byId.get(unit_id);
      if (!unit || !isQuoteKind(unit.kind) || unit.quote_status !== 'verified' || !unit.quote
          || !unit.content_sha256 || !unit.text_source || unit.annotation_state === 'removed') return [];
      return [{
        index, unit,
        draft: {
          ...draft, item_key: reading.item_key, quote: unit.quote, attachment_key: unit.attachment_key ?? undefined,
        },
        source: {
          content_sha256: unit.content_sha256, attachment_key: unit.attachment_key, text_source: unit.text_source, page: unit.page,
        },
      }];
    });
    const review = eligible.length ? await addReviewEvidence(
      reviewDirectory(dataDir, library, slug), eligible.map(({ draft }) => draft), eligible.map(({ source }) => source),
    ) : { results: [], corrupt_lines: [], corrupt_line_count: 0 };
    const results: PromotionResult[] = promotions.map(({ unit_id }) => ({
      unit_id, item_key: reading.item_key, status: 'rejected',
      reason: byId.has(unit_id) ? 'unit_is_not_an_eligible_verified_quote' : 'unit_not_found',
    }));
    let changed = false;
    for (const [position, result] of review.results.entries()) {
      const { index, unit, source } = eligible[position]!;
      results[index] = { unit_id: unit.unit_id, ...result };
      if (result.status !== 'accepted' && result.status !== 'duplicate') continue;
      if (unit.promoted_in?.some((link) => sameLibrary(link.library, library) && link.slug === slug
          && link.card_id === result.card_id && link.content_sha256 === source.content_sha256)) continue;
      unit.promoted_in = [...(unit.promoted_in ?? []), { library, slug, card_id: result.card_id, content_sha256: source.content_sha256 }];
      changed = true;
    }
    if (changed) {
      reading.revision++;
      reading.updated_at = new Date().toISOString();
      await saveReading(directory, reading);
    }
    return {
      results, revision: reading.revision,
      corrupt_lines: review.corrupt_lines, corrupt_line_count: review.corrupt_line_count,
    };
  });
}
