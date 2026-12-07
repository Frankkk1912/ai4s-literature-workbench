import type { ClusterItem } from '../citation/citeproc-engine.js';
import type { DraftMarker } from './draft-markers.js';
import { resolveDraftReference, type DraftSources } from './draft-sources.js';
import { verifyReviewDraft } from './verify.js';
import { field, pubmedId } from './zotero-items.js';

const VERDICTS = ['machine_passed', 'supported', 'pending', 'warning', 'partial', 'error', 'unsupported'] as const;

export async function reviewBibliographyAudit(
  directory: string,
  draft: string,
  sources: DraftSources,
  markers: DraftMarker[],
  clusters: ClusterItem[][],
  items: Map<string, Record<string, unknown>>,
  data: Map<string, Record<string, unknown>>,
) {
  const counts = new Map<string, number>();
  const tiers = new Map<string, Set<string>>();
  const locators = new Map<string, Set<string>>();
  const evidencePages = new Map<string, Set<string>>();
  for (const cluster of clusters) {
    for (const key of new Set(cluster.map((item) => item.id))) counts.set(key, (counts.get(key) ?? 0) + 1);
    // Prefer cluster locators (includes #26 auto-filled page labels).
    for (const item of cluster) {
      if (!item.locator) continue;
      const pages = locators.get(item.id) ?? new Set<string>();
      pages.add(item.locator);
      locators.set(item.id, pages);
    }
  }
  for (const marker of markers) {
    for (const ref of marker.references) {
      const resolved = resolveDraftReference(ref, sources);
      if ('code' in resolved) continue;
      const key = resolved.item.item_key;
      const known = tiers.get(key) ?? new Set<string>();
      const tier = resolved.card?.support_tier ?? (resolved.item.text_status === 'abstract_only' ? 'abstract' : 'item_only');
      known.add(tier);
      tiers.set(key, known);
      if (ref.locator) {
        const pages = locators.get(key) ?? new Set<string>();
        pages.add(ref.locator);
        locators.set(key, pages);
      }
      if (resolved.card?.page_source === 'exact' && resolved.card.page_label) {
        const pages = evidencePages.get(key) ?? new Set<string>();
        pages.add(resolved.card.page_label);
        evidencePages.set(key, pages);
      }
    }
  }

  const report = await verifyReviewDraft(directory, draft);
  const sentenceId = ({ line, column }: { line: number; column: number }) => `S-${line}-${column}`;
  const semantic = new Map<string, typeof VERDICTS[number]>(
    report.semantic_skeleton.map((entry) => [entry.id, entry.verdict ?? 'pending']),
  );
  const verdicts = new Map<string, typeof VERDICTS[number]>();
  for (const sentence of report.sentences) {
    const decision = semantic.get(sentenceId(sentence)) ?? 'machine_passed';
    for (const key of sentence.item_keys) {
      if (VERDICTS.indexOf(decision) > VERDICTS.indexOf(verdicts.get(key) ?? 'machine_passed')) verdicts.set(key, decision);
    }
  }
  // Marker findings have their own line/column. Sentence findings have a null item key.
  // #24: number_mismatch / truncated-span infos must not paint the bibliography row as error.
  const NEVER_ESCALATE = new Set([
    'semantic_partial', 'semantic_unsupported', 'number_mismatch', 'quote_span_too_short',
  ]);
  const sentenceKeys = new Map(report.sentences.map((sentence) => [sentenceId(sentence), sentence.item_keys]));
  for (const issue of report.issues) {
    if (issue.severity === 'info' || NEVER_ESCALATE.has(issue.code)) continue;
    const verdict = issue.severity === 'error' ? 'error' : 'warning';
    const keys = issue.item_key ? [issue.item_key] : sentenceKeys.get(sentenceId(issue)) ?? [];
    for (const key of keys) {
      if (VERDICTS.indexOf(verdict) > VERDICTS.indexOf(verdicts.get(key) ?? 'machine_passed')) verdicts.set(key, verdict);
    }
  }
  return [...items].map(([key, metadata]) => {
    const item = data.get(key)!;
    return {
      item_key: key, doi: sources.items.get(key)?.doi ?? field(metadata.DOI) ?? field(item.DOI) ?? null,
      pmid: pubmedId(metadata, item) ?? null,
      cite_count: counts.get(key) ?? 0,
      support_tier: [...(tiers.get(key) ?? [])].sort().join(', '),
      verification_verdict: verdicts.get(key) ?? 'machine_passed',
      citation_locators: [...(locators.get(key) ?? [])].join(', '),
      evidence_page_labels: [...(evidencePages.get(key) ?? [])].join(', '),
    };
  });
}

export function bibliographyAuditTable(rows: Awaited<ReturnType<typeof reviewBibliographyAudit>>) {
  const cell = (value: unknown) => String(value ?? '').replaceAll('&', '&amp;').replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;').replaceAll('\\', '\\\\').replaceAll('|', '\\|').replace(/\r\n?|\n/gu, ' ');
  return [
    '# Bibliography audit', '',
    '| Item key | DOI | PMID | Cite count | Support tier | Verification verdict | Citation locators | Exact evidence pages |',
    '| --- | --- | --- | ---: | --- | --- | --- | --- |',
    ...rows.map((row) => `| ${Object.values(row).map(cell).join(' | ')} |`), '',
  ].join('\n');
}
