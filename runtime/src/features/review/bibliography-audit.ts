import type { ClusterItem } from '../citation/citeproc-engine.js';
import type { DraftMarker } from './draft-markers.js';
import { resolveDraftReference, type DraftSources } from './draft-sources.js';
import { verifyReviewDraft } from './verify.js';
import { field } from './zotero-items.js';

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
  for (const cluster of clusters) {
    for (const key of new Set(cluster.map((item) => item.id))) counts.set(key, (counts.get(key) ?? 0) + 1);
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
  const sentenceKeys = new Map(report.sentences.map((sentence) => [sentenceId(sentence), sentence.item_keys]));
  for (const issue of report.issues) {
    if (issue.severity === 'info' || issue.code === 'semantic_partial' || issue.code === 'semantic_unsupported') continue;
    const verdict = issue.severity === 'error' ? 'error' : 'warning';
    const keys = issue.item_key ? [issue.item_key] : sentenceKeys.get(sentenceId(issue)) ?? [];
    for (const key of keys) {
      if (VERDICTS.indexOf(verdict) > VERDICTS.indexOf(verdicts.get(key) ?? 'machine_passed')) verdicts.set(key, verdict);
    }
  }
  return [...items].map(([key, metadata]) => {
    const item = data.get(key)!;
    const pmid = String(metadata.PMID ?? item.PMID ?? item.pmid ?? '').match(/^\d+$/u)?.[0]
      ?? field(item.extra)?.match(/^\s*PMID\s*:\s*(\d+)\b/imu)?.[1] ?? null;
    return {
      item_key: key, doi: sources.items.get(key)?.doi ?? field(metadata.DOI) ?? field(item.DOI) ?? null, pmid,
      cite_count: counts.get(key) ?? 0,
      support_tier: [...(tiers.get(key) ?? [])].sort().join(', '),
      verification_verdict: verdicts.get(key) ?? 'machine_passed',
    };
  });
}

export function bibliographyAuditTable(rows: Awaited<ReturnType<typeof reviewBibliographyAudit>>) {
  const cell = (value: unknown) => String(value ?? '').replaceAll('&', '&amp;').replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;').replaceAll('\\', '\\\\').replaceAll('|', '\\|').replace(/\r\n?|\n/gu, ' ');
  return [
    '# Bibliography audit', '',
    '| Item key | DOI | PMID | Cite count | Support tier | Verification verdict |',
    '| --- | --- | --- | ---: | --- | --- |',
    ...rows.map((row) => `| ${Object.values(row).map(cell).join(' | ')} |`), '',
  ].join('\n');
}
