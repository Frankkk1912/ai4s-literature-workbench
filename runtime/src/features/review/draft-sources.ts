import { loadReviewCorpus } from './corpus.js';
import type { DraftReference } from './draft-markers.js';
import { readEvidence } from './evidence-store.js';
import { loadReviewProject } from './project.js';
import type { CorpusEntry, EvidenceCard } from './schemas.js';

export async function loadDraftSources(directory: string) {
  const project = await loadReviewProject(directory);
  const [corpus, evidence] = await Promise.all([loadReviewCorpus(directory, project), readEvidence(directory)]);
  return {
    project,
    items: new Map(corpus.entries.map((item) => [item.item_key, item])),
    cards: new Map(evidence.cards.map((card) => [card.card_id, card])),
  };
}

export type DraftSources = Awaited<ReturnType<typeof loadDraftSources>>;
type Resolution = { item: CorpusEntry; card?: EvidenceCard }
  | { code: 'fabricated_key' | 'unknown_card' | 'unknown_item'; card?: EvidenceCard };

export function resolveDraftReference(reference: DraftReference, sources: DraftSources): Resolution {
  if (reference.kind === 'invalid') return { code: 'fabricated_key' };
  if (reference.kind === 'item') {
    const item = sources.items.get(reference.key);
    return item ? { item } : { code: 'unknown_item' };
  }
  const card = sources.cards.get(reference.key);
  if (!card) return { code: 'unknown_card' };
  const item = sources.items.get(card.item_key);
  return item ? { item, card } : { code: 'unknown_item', card };
}
