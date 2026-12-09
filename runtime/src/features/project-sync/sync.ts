import { readFile } from 'node:fs/promises';
import type { LibraryRef } from '../../api/web-client.js';
import type { ToolContext } from '../../registry/registry.js';
import { applyImportPlan, dryRunImportPlan } from '../import-plan/apply.js';
import { canonicalPlanHash, validateImportReceipt, type ImportPlan, type ImportPlanAction } from '../import-plan/contract.js';
import { displayMetricYear, isPreprintEvidence, mergeMetricIntoExtra, metricFromEvidence, synchronizeCurrentMetricTags, type EvidenceMetric } from '../evidence-metrics.js';
import { renderReportMarkdown, sha256 } from './report-renderer.js';
import { projectReceiptPath, projectStatePath, readProjectState, writeProjectState, type ProjectSyncState } from './state.js';

const REPORT_TAG = 'AI4S:Artifact:LiteratureReport';
const LARGE_CREATE_THRESHOLD = 50;

interface ItemData {
  [field: string]: unknown;
  tags?: Array<string | { tag: string }>;
  note?: string;
}
function dataOf(value: any): ItemData { return value?.data && typeof value.data === 'object' ? value.data : value ?? {}; }
function keyOf(value: any): string { return String(value?.key ?? value?.data?.key ?? ''); }
function versionOf(value: any): number | null {
  const version = value?.version ?? value?.data?.version;
  return Number.isInteger(version) ? version : null;
}
function cleanDoi(value: unknown): string {
  return String(value ?? '').trim().toLowerCase().replace(/^https?:\/\/(dx\.)?doi\.org\//, '').replace(/^doi:\s*/, '').replace(/[ .]+$/, '');
}
function cleanPmid(value: unknown): string { return String(value ?? '').match(/\d+/)?.[0] ?? ''; }
function recommendationKey(value: string): string {
  const key = value.trim();
  if (/^(?:pmid:\s*)?\d+$/i.test(key)) return `pmid:${cleanPmid(key)}`;
  const doi = cleanDoi(key);
  return /^10\.\d+\//.test(doi) ? `doi:${doi}` : key;
}
function evidenceAliases(id: string, record: Record<string, unknown>): string[] {
  const found = identity(record);
  const aliases = [id];
  if (found.doi) aliases.push(`doi:${found.doi}`, found.doi);
  if (found.pmid) aliases.push(`pmid:${found.pmid}`, found.pmid);
  const sourceId = String(record.id ?? record.source_id ?? '').trim();
  if (sourceId) aliases.push(sourceId);
  return [...new Set(aliases)];
}
function aliasIndex(byId: Map<string, Record<string, unknown>>): Map<string, Set<string>> {
  const aliases = new Map<string, Set<string>>();
  for (const [id, record] of byId) {
    const pmid = identity(record).pmid;
    for (const alias of evidenceAliases(id, record)) {
      const keys = [alias];
      // A numeric source id is not a PMID unless it is this record's PMID.
      if (!/^\d+$/.test(alias) || alias === pmid) keys.push(recommendationKey(alias));
      for (const key of new Set(keys)) {
        if (!aliases.has(key)) aliases.set(key, new Set());
        aliases.get(key)!.add(id);
      }
    }
  }
  return aliases;
}
function resolveAlias(
  value: string,
  byId: Map<string, Record<string, unknown>>,
  aliases: Map<string, Set<string>>,
  kind = 'Selection value',
): string | undefined {
  if (byId.has(value)) return value;
  const normalized = recommendationKey(value);
  if (byId.has(normalized)) return normalized;
  const matches = aliases.get(value) ?? aliases.get(normalized);
  if (!matches?.size) return undefined;
  if (matches.size !== 1) throw new Error(`${kind} matches more than one record; use the stable evidence ID: ${value}`);
  return [...matches][0];
}
function normalizedTitle(value: unknown): string {
  return String(value ?? '').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').replace(/\s+/g, ' ').trim();
}
function yearOf(value: unknown): string { return String(value ?? '').match(/(?:19|20)\d{2}/)?.[0] ?? ''; }
function identity(record: Record<string, unknown>) {
  return { doi: cleanDoi(record.doi ?? record.DOI), pmid: cleanPmid(record.pmid ?? record.PMID ?? record.pubmed_id ?? String(record.extra ?? '').match(/(?:^|\n)PMID:\s*(\d+)/i)?.[1]), title: normalizedTitle(record.title), year: yearOf(record.date ?? record.year) };
}
function candidateIdentity(candidate: any) { return identity(dataOf(candidate)); }

export function stableEvidenceId(record: Record<string, any>): string {
  const found = identity(record);
  let computed: string;
  if (found.doi) computed = `doi:${found.doi}`;
  else if (found.pmid) computed = `pmid:${found.pmid}`;
  else {
    const source = String(record.source ?? 'source').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
    const sourceId = String(record.id ?? record.source_id ?? '').trim();
    if (sourceId) computed = `source:${source || 'source'}:${sourceId}`;
    else if (found.title) computed = `title-sha256:${sha256(found.title)}`;
    else throw new Error('Evidence record has no stable identifier or usable title');
  }
  const supplied = String(record.evidence_id ?? '').trim();
  if (supplied && supplied !== computed) throw new Error(`Evidence ID mismatch: ${supplied} != ${computed}`);
  return computed;
}

function evidenceRecords(value: any): Record<string, any>[] {
  if (Array.isArray(value)) return value;
  for (const key of ['records', 'ranked', 'results', 'items']) if (Array.isArray(value?.[key])) return value[key];
  throw new Error('Evidence JSON must be an array or contain records/ranked/results/items');
}

function creators(record: Record<string, any>): Array<Record<string, string>> {
  const raw = record.creators ?? record.authors ?? [];
  const values = Array.isArray(raw) ? raw : String(raw).split(';');
  const output: Array<Record<string, string>> = [];
  for (const value of values) {
    if (value && typeof value === 'object') {
      const lastName = String(value.lastName ?? value.last_name ?? '').trim();
      const firstName = String(value.firstName ?? value.first_name ?? '').trim();
      const name = String(value.name ?? '').trim();
      if (lastName) output.push({ creatorType: String(value.creatorType ?? 'author'), lastName, ...(firstName ? { firstName } : {}) });
      else if (name) output.push({ creatorType: String(value.creatorType ?? 'author'), name });
    } else {
      const name = String(value ?? '').trim();
      if (name) output.push({ creatorType: 'author', name });
    }
  }
  return output;
}

function articleTypeTags(record: Record<string, any>): string[] {
  const raw = record.article_types ?? record.publication_types ?? [];
  const values = Array.isArray(raw) ? raw : String(raw).split(';');
  const aliases: Record<string, string> = {
    'journal article': 'Article', article: 'Article', review: 'Review', 'systematic review': 'Systematic Review',
    'meta analysis': 'Meta-Analysis', 'clinical trial': 'Clinical Trial',
    'randomized controlled trial': 'Randomized Controlled Trial', preprint: 'Preprint', letter: 'Letter', editorial: 'Editorial', guideline: 'Guideline',
  };
  const tags = values.map((value) => {
    const original = String(value ?? '').replace(/\s+/g, ' ').trim();
    const key = original.toLowerCase().replace(/[_-]+/g, ' ').replace(/[^a-z0-9 ]+/g, '').replace(/\s+/g, ' ').trim();
    return original ? `AI4S:ArticleType:${aliases[key] ?? original.slice(0, 80)}` : '';
  }).filter(Boolean);
  return [...new Set(tags)].sort();
}

function zoteroItem(record: Record<string, any>, tags: string[]): Record<string, any> | null {
  const found = identity(record);
  const source = String(record.source ?? '').toLowerCase();
  const types = String(record.article_types ?? record.publication_types ?? '').toLowerCase();
  const journal = String(record.journal ?? record.publicationTitle ?? '').trim();
  const itemType = record.itemType === 'preprint' || source === 'arxiv' || types.includes('preprint') ? 'preprint'
    : record.itemType === 'journalArticle' || ['pubmed', 'wos', 'web-of-science', 'webofscience'].includes(source) || journal ? 'journalArticle' : null;
  if (!found.title || !itemType) return null;
  const item: Record<string, any> = {
    itemType, title: String(record.title).replace(/\s+/g, ' ').trim(), creators: creators(record),
    tags: [...new Set([...tags, ...articleTypeTags(record)])].sort().map((tag) => ({ tag })),
  };
  const optional: Record<string, unknown> = {
    abstractNote: record.abstract ?? record.abstractNote, date: record.date ?? record.year,
    DOI: found.doi, url: record.url,
    volume: record.volume, issue: record.issue, pages: record.pages ?? record.page,
    ...(itemType === 'preprint' ? { repository: record.repository ?? journal } : { publicationTitle: journal }),
  };
  for (const [key, value] of Object.entries(optional)) if (value !== undefined && value !== null && String(value).trim()) item[key] = String(value).trim();
  if (found.pmid) item.extra = `PMID: ${found.pmid}`;
  return item;
}

async function allCollections(ctx: ToolContext, lib: LibraryRef): Promise<any[]> {
  const output: any[] = [];
  let start = 0;
  let hasMore = true;
  while (hasMore) {
    const page = await ctx.web.listCollections(lib, { limit: 100, start });
    output.push(...page.data);
    hasMore = page.data.length > 0 && output.length < page.totalResults;
    if (hasMore) start += page.data.length;
  }
  return output;
}

async function allItems(ctx: ToolContext, lib: LibraryRef, collectionKey?: string): Promise<any[]> {
  const output: any[] = [];
  let start = 0;
  let hasMore = true;
  while (hasMore) {
    const page = await ctx.web.listItems(lib, { collectionKey, top: true, includeTrashed: false, limit: 100, start });
    output.push(...page.data);
    hasMore = output.length < page.totalResults;
    if (hasMore && !page.data.length) throw new Error('Incomplete Web API item listing');
    start += page.data.length;
  }
  return output;
}

async function actionsFor(ctx: ToolContext, lib: LibraryRef, records: Array<{ id: string; record: Record<string, unknown> }>, tags: string[], collectionKey?: string, syncedItems: ProjectSyncState['synced_items'] = {}) {
  const actions: ImportPlanAction[] = [];
  const risks: string[] = [];
  let collectionItems: any[] | undefined;
  let libraryItems: any[] | undefined;
  for (let index = 0; index < records.length; index += 1) {
    const { id, record } = records[index]!;
    const foundIdentity = identity(record);
    const item = zoteroItem(record, tags);
    const base = { evidence_id: id, display_rank: index + 1, source: { database: String(record.source ?? '') || null, record_id: String(record.id ?? '') || null } };
    if (!item || (!foundIdentity.doi && !foundIdentity.pmid)) {
      actions.push({ ...base, decision: 'check', reason_codes: ['missing-stable-id-or-unsupported-item'], item, match: null });
      risks.push(`${id}:missing-stable-id-or-unsupported-item`); continue;
    }
    const matches = (candidate: any) => {
      const live = candidateIdentity(candidate);
      return Boolean((foundIdentity.doi && foundIdentity.doi === live.doi) || (foundIdentity.pmid && foundIdentity.pmid === live.pmid));
    };
    let bound: any = null;
    const saved = syncedItems[id];
    if (saved) {
      try { bound = await ctx.web.getItem(lib, saved.item_key); }
      catch (error: any) { if (error?.status !== 404) throw error; }
      if (bound && (dataOf(bound).deleted || dataOf(bound).parentItem)) bound = null;
      if (bound && !matches(bound)) {
        actions.push({ ...base, decision: 'check', reason_codes: ['bound-item-identifier-mismatch'], item, match: null });
        risks.push(`${id}:bound-item-identifier-mismatch`); continue;
      }
    }
    if (!bound) collectionItems ??= collectionKey ? await allItems(ctx, lib, collectionKey) : [];
    let exact = bound ? [bound] : collectionItems!.filter(matches);
    if (!exact.length) {
      libraryItems ??= await allItems(ctx, lib);
      exact = libraryItems.filter(matches);
    }
    if (exact.length === 1) {
      const live = candidateIdentity(exact[0]);
      const conflicts = Boolean((foundIdentity.doi && live.doi && foundIdentity.doi !== live.doi) || (foundIdentity.pmid && live.pmid && foundIdentity.pmid !== live.pmid));
      if (!conflicts && versionOf(exact[0]) !== null && keyOf(exact[0])) {
        const priorityTags = (dataOf(exact[0]).tags ?? []).map((entry) => typeof entry === 'string' ? entry : entry.tag).filter((tag) => /^AI4S:Priority:[1-3]$/.test(tag));
        const managedPriorityTag = saved?.item_key === keyOf(exact[0]) && saved.managed_priority && priorityTags.length === 1 && priorityTags[0] === `AI4S:Priority:${saved.managed_priority}` ? priorityTags[0] : null;
        actions.push({ ...base, decision: 'reuse', reason_codes: [bound ? 'state-key-identifier-match' : 'unique-doi-or-pmid-match'], item,
          match: { zotero_key: keyOf(exact[0]), zotero_version: versionOf(exact[0]), match_kind: bound ? 'state-key' : foundIdentity.doi === live.doi ? 'doi' : 'pmid', existing_priority_tags: priorityTags, managed_priority_tag: managedPriorityTag } });
        continue;
      }
    }
    if (exact.length > 0) {
      actions.push({ ...base, decision: 'check', reason_codes: ['multiple-or-conflicting-identifier-matches'], item, match: null });
      risks.push(`${id}:multiple-or-conflicting-identifier-matches`); continue;
    }
    const titleCandidate = (libraryItems ?? collectionItems ?? []).some((candidate) => {
      const live = candidateIdentity(candidate);
      return foundIdentity.title && foundIdentity.title === live.title && (!foundIdentity.year || !live.year || foundIdentity.year === live.year);
    });
    if (titleCandidate) {
      actions.push({ ...base, decision: 'check', reason_codes: ['title-only-candidate'], item, match: null });
      risks.push(`${id}:title-only-candidate`); continue;
    }
    actions.push({ ...base, decision: 'create', reason_codes: ['no-library-identifier-match'], item, match: null });
  }
  return { actions, risks };
}

function ownedNote(item: any, projectTag: string): boolean {
  const tags = (dataOf(item).tags ?? []).map((entry: any) => typeof entry === 'string' ? entry : entry?.tag);
  return tags.includes(REPORT_TAG) && tags.includes(projectTag);
}
function compactEvidenceRisks(values: string[]): string[] {
  const counts = new Map<string, number>();
  for (const value of values) {
    const separator = value.lastIndexOf(':');
    const reason = separator >= 0 ? value.slice(separator + 1) : value;
    counts.set(reason, (counts.get(reason) ?? 0) + 1);
  }
  return [...counts.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([reason, count]) => `${reason}:${count}`);
}
async function notesInCollection(ctx: ToolContext, lib: LibraryRef, collectionKey: string): Promise<any[]> {
  return (await ctx.web.listItems(lib, { collectionKey, itemType: 'note', top: true, limit: 100 })).data;
}

export interface ProjectSyncInput {
  projectSlug: string;
  collectionName?: string;
  searchDate: string;
  reportPath: string;
  evidencePath: string;
  selectionPath?: string;
  priorityRecommendationsPath?: string;
  confirmReviewId?: string;
  /** Overwrite a managed report note even when its HTML no longer matches the stored hash. */
  confirmReportOverwrite?: boolean;
}

/** Collapse Zotero note HTML drift (entities / whitespace) before hashing. */
export function normalizeNoteHtml(html: string): string {
  return html
    .replace(/\r\n/g, '\n')
    .replace(/&nbsp;/gi, '\u00a0')
    .replace(/&#160;/g, '\u00a0')
    .replace(/[ \t\f\v]+/g, ' ')
    .replace(/\n+/g, '\n')
    .replace(/>\s+</g, '><')
    .trim();
}

function noteContentHash(html: string): string {
  return sha256(normalizeNoteHtml(html));
}
export interface ProjectSyncResult {
  status: 'complete' | 'needs_review' | 'blocked'; collectionName: string; collectionKey?: string;
  created: number; reused: number; unchanged?: number; report: 'created' | 'updated' | 'unchanged' | 'pending'; risks: string[]; reviewId?: string;
  metrics: {
    updated: number; missing: number; preprintsSkipped: number; displayYear: number; status: string;
    applied: boolean; skipped_reason: string | null;
  };
  priority_applied: boolean;
  priority_skipped_reason: string | null;
  createReview?: {
    collection_name: string; collection_key: string | null; collection_exists: boolean;
    new_items: number; previously_synced: number; evidence_ids: string[];
  };
}

export async function syncLiteratureProject(ctx: ToolContext, lib: LibraryRef, input: ProjectSyncInput): Promise<ProjectSyncResult> {
  const [reportBytes, evidenceBytes] = await Promise.all([readFile(input.reportPath), readFile(input.evidencePath)]);
  if (reportBytes.byteLength > 2_000_000) throw new Error('report.md exceeds the 2 MB project-sync limit');
  const reportHtml = renderReportMarkdown(reportBytes.toString('utf8'));
  const reportHash = sha256(reportHtml);
  const evidenceHash = sha256(evidenceBytes);
  const evidenceDocument = JSON.parse(evidenceBytes.toString('utf8'));
  const evidence = evidenceRecords(evidenceDocument);
  const byId = new Map(evidence.map((record) => [stableEvidenceId(record), record]));
  const aliases = aliasIndex(byId);
  let selectedIds = [...byId.keys()];
  if (input.selectionPath) {
    const selection = JSON.parse(await readFile(input.selectionPath, 'utf8'));
    if (selection?.schema_version !== '1.0' || !Array.isArray(selection.evidence_ids) || !selection.evidence_ids.length) throw new Error('Selection JSON must contain schema_version 1.0 and evidence_ids');
    const requested = selection.evidence_ids.map(String);
    if (new Set(requested).size !== requested.length) throw new Error('Selection contains duplicate evidence IDs');
    const unknown: string[] = [];
    selectedIds = requested.map((value: string) => {
      const resolved = resolveAlias(value, byId, aliases);
      if (!resolved) unknown.push(value);
      return resolved ?? value;
    });
    if (unknown.length) {
      throw new Error(`Selection contains unknown evidence IDs: ${unknown.join(', ')}. Use a stable evidence ID (doi:..., pmid:...), a bare DOI, a PMID, or the record id.`);
    }
  }
  if (new Set(selectedIds).size !== selectedIds.length) throw new Error('Selection contains duplicate evidence IDs');
  const metricYear = displayMetricYear(input.searchDate);
  const metricsById = new Map<string, EvidenceMetric>();
  let metricsMissing = 0;
  let metricsPreprintsSkipped = 0;
  for (const id of selectedIds) {
    const record = byId.get(id)!;
    if (isPreprintEvidence(record)) { metricsPreprintsSkipped += 1; continue; }
    // Provenance for this item's metric payload, not the whole changing batch.
    const metric = metricFromEvidence(record, sha256(JSON.stringify(record.easyscholar ?? {})));
    if (metric) metricsById.set(id, metric);
    else metricsMissing += 1;
  }
  const enrichment = evidenceDocument?.easyscholar_enrichment;
  const enrichmentStatus = typeof enrichment?.status === 'string' ? enrichment.status : null;
  // metricsMissing counts input records that lack EasyScholar fields — not Zotero library state.
  // When this call had no enrichment input at all, do not pretend every selected item is missing.
  const metricsApplied = metricsById.size > 0;
  const metrics = {
    updated: metricsById.size,
    missing: metricsApplied || enrichmentStatus ? metricsMissing : 0,
    preprintsSkipped: metricsPreprintsSkipped,
    displayYear: metricYear,
    status: enrichmentStatus
      ?? (metricsApplied ? 'present-without-summary' : 'skipped-no-enrichment-input'),
    applied: metricsApplied,
    skipped_reason: metricsApplied || enrichmentStatus ? null : 'no-enrichment-input',
  };

  let priorityMetadata: ImportPlan['priority'] | undefined;
  let prioritySkipped: string | undefined;
  const priorityLevels = new Map<string, { level: 1 | 2 | 3; reasons: string[] }>();
  // Default Priority 1 for every selected item even when no sidecar is supplied,
  // so sync never silently leaves AI4S:Priority:* tags blank (#7).
  for (const id of selectedIds) priorityLevels.set(id, { level: 1, reasons: [] });
  if (input.priorityRecommendationsPath) {
    const bytes = await readFile(input.priorityRecommendationsPath);
    const value = JSON.parse(bytes.toString('utf8'));
    if (value?.schema_version !== '1.0' || value?.artifact_type !== 'literature-priority-recommendations') throw new Error('Unsupported priority recommendations artifact');
    if (value.scope !== input.projectSlug) {
      prioritySkipped = `scope-mismatch: sidecar scope "${String(value.scope ?? '')}" does not match project "${input.projectSlug}". Selected papers were imported at Priority 1. To apply Priority 2/3, re-run recommend-priority --ranked-json <ranked_all.json> --scope ${input.projectSlug} (or review --scope ${input.projectSlug}) and sync again.`;
    } else if (value.default_for_selected !== 1) throw new Error('Priority recommendations do not match the project default');
    else {
    if (!['metadata', 'abstract', 'mixed', 'full-text'].includes(value.review_depth)) throw new Error('Invalid priority review_depth');
    const recommended = new Map<string, number>();
    for (const [key, recommendation] of Object.entries<any>(value.recommendations ?? {})) {
      const id = resolveAlias(String(key), byId, aliases, 'Priority recommendation');
      if (!id) throw new Error(`Priority recommendations contain unknown evidence ID: ${key}`);
      if (![2, 3].includes(recommendation?.priority) || !Array.isArray(recommendation?.reason_codes) || !recommendation.reason_codes.length) throw new Error(`Invalid priority recommendation for ${key}`);
      if (recommended.has(id) && recommended.get(id) !== recommendation.priority) throw new Error(`Conflicting priority aliases for ${id}`);
      recommended.set(id, recommendation.priority);
      if (selectedIds.includes(id)) priorityLevels.set(id, { level: recommendation.priority, reasons: recommendation.reason_codes.map(String) });
    }
    priorityMetadata = { source_sha256: sha256(bytes), scope: input.projectSlug, review_depth: value.review_depth, default_for_selected: 1 };
    }
  }
  const priority = {
    priority_applied: Boolean(priorityMetadata),
    priority_skipped_reason: priorityMetadata ? null : (prioritySkipped ?? 'no-priority-recommendations-path'),
  };

  const statePath = projectStatePath(ctx.config.dataDir, lib, input.projectSlug);
  const state = await readProjectState(statePath);
  const requestedCollectionName = input.collectionName?.trim();
  const collectionName = requestedCollectionName || state?.collection_name;
  if (!collectionName) throw new Error('collection_name is required for the first project sync');
  const collections = await allCollections(ctx, lib);
  const nameMatches = collections.filter((item) => String(dataOf(item).name ?? '') === collectionName);
  const risks: string[] = [];
  let collectionKey: string | undefined;
  if (state) {
    if (requestedCollectionName && requestedCollectionName !== state.collection_name) risks.push('collection-name-conflicts-with-binding');
    const bound = collections.find((item) => keyOf(item) === state.collection_key);
    if (!bound) risks.push('bound-collection-missing');
    else if (String(dataOf(bound).name ?? '') !== collectionName) risks.push('bound-collection-renamed');
    else collectionKey = state.collection_key;
  } else if (nameMatches.length > 1) risks.push('multiple-exact-collection-matches');
  else if (nameMatches.length === 1) collectionKey = keyOf(nameMatches[0]);

  const projectTag = `project:${input.projectSlug}`;
  // Note drift must not block bibliographic item sync (#21): warn and skip the
  // note unless confirm_report_overwrite is set.
  let reportNoteManuallyModified = false;
  if (collectionKey) {
    const notes = (await notesInCollection(ctx, lib, collectionKey)).filter((item) => ownedNote(item, projectTag));
    if (notes.length > 1) risks.push('multiple-owned-report-notes');
    else if (state) {
      let note: any;
      try { note = await ctx.web.getItem(lib, state.report_note_key); } catch { risks.push('bound-report-note-missing'); }
      if (note && (notes.length !== 1 || keyOf(note) !== keyOf(notes[0]))) risks.push('bound-report-note-mismatch');
      if (note) {
        const html = String(dataOf(note).note ?? '');
        // Accept either the normalized hash (current) or a legacy raw hash.
        if (noteContentHash(html) !== state.report_note_sha256 && sha256(html) !== state.report_note_sha256) {
          reportNoteManuallyModified = true;
        }
      }
    } else if (notes.length === 1 && noteContentHash(String(dataOf(notes[0]).note ?? '')) !== reportHash) {
      risks.push('unbound-existing-report-note');
    }
  }
  if (risks.length) return { status: 'needs_review', collectionName, collectionKey, created: 0, reused: 0, report: 'pending', risks, metrics, ...priority };

  // A recurring project should not accumulate one search-date tag per run on
  // every previously selected paper. The date remains in the report, plan
  // metadata, state, and private receipt; Zotero membership uses a stable tag.
  const tags = [projectTag];
  const selected = selectedIds.map((id) => ({ id, record: byId.get(id)! }));
  const classified = await actionsFor(ctx, lib, selected, tags, collectionKey, state?.synced_items);
  for (const action of classified.actions) {
    const metric = metricsById.get(action.evidence_id);
    if (metric && action.item) {
      const extra = mergeMetricIntoExtra(action.item.extra, metricYear, metric);
      if (extra === null) throw new Error(`Unable to create managed metrics Extra for ${action.evidence_id}`);
      action.item.extra = extra;
      action.item.tags = synchronizeCurrentMetricTags(action.item.tags ?? [], extra);
    }
    const priority = priorityLevels.get(action.evidence_id);
    if (!priority) continue;
    const itemTags = action.item?.tags ?? [];
    if (!itemTags.some((entry: any) => entry?.tag === `AI4S:Priority:${priority.level}`)) itemTags.push({ tag: `AI4S:Priority:${priority.level}` });
    action.priority_recommendation = { level: priority.level, reason_codes: priority.reasons, tag_decision: 'add' };
  }
  const createIds = classified.actions.filter((action) => action.decision === 'create').map((action) => action.evidence_id);
  const createCount = createIds.length;
  const previouslySynced = new Set([...(state?.synced_evidence_ids ?? []), ...Object.keys(state?.synced_items ?? {})]);
  const previousCreateIds = createIds.filter((id) => previouslySynced.has(id));
  const createReview = {
    collection_name: collectionName, collection_key: collectionKey ?? null, collection_exists: Boolean(collectionKey),
    new_items: createCount, previously_synced: previousCreateIds.length, evidence_ids: previousCreateIds,
  };
  if (previousCreateIds.length) return { status: 'needs_review', collectionName, collectionKey, created: 0, reused: 0, report: 'pending', risks: ['previously-synced-would-create', ...compactEvidenceRisks(classified.risks)], createReview, metrics, ...priority };
  if (classified.risks.length) return { status: 'needs_review', collectionName, collectionKey, created: 0, reused: 0, report: 'pending', risks: compactEvidenceRisks(classified.risks), metrics, ...priority };
  const reviewId = sha256(JSON.stringify({ project: input.projectSlug, library: lib, collection: collectionName, collectionKey, createIds, reportHash, evidenceHash, priorityHash: priorityMetadata?.source_sha256 ?? null, selectedIds }));
  if (createCount > LARGE_CREATE_THRESHOLD && input.confirmReviewId !== reviewId) return { status: 'needs_review', collectionName, collectionKey, created: 0, reused: 0, report: 'pending', risks: [`large-create-batch:${createCount}`], createReview, reviewId, metrics, ...priority };

  const plan: ImportPlan = {
    schema_version: '1.0', plan_type: 'zotero-import', created_at: new Date().toISOString(), plan_hash: '',
    project: { slug: input.projectSlug, search_date: input.searchDate },
    target: { library_type: lib.type, library_id: lib.id, collection_name: collectionName, tags },
    matching: { mode: 'web-api-local-match', source_library_version: null, candidate_limit: 100, unchecked_create: false },
    actions: classified.actions, ...(priorityMetadata ? { priority: priorityMetadata } : {}),
    summary: { selected: classified.actions.length, create: createCount, reuse: classified.actions.filter((action) => action.decision === 'reuse').length, check: 0, skip: 0 },
  };
  plan.plan_hash = canonicalPlanHash(plan);
  const dryRun = await dryRunImportPlan(ctx, plan, lib);
  if (dryRun.status !== 'ready' || dryRun.blockingIssues.length) return { status: 'needs_review', collectionName, collectionKey, created: 0, reused: 0, report: 'pending', risks: compactEvidenceRisks(dryRun.blockingIssues), metrics, ...priority };
  const applied = await applyImportPlan(ctx, plan, lib, projectReceiptPath(ctx.config.dataDir, lib, input.projectSlug, plan.plan_hash));
  collectionKey = applied.collectionKey ?? collectionKey;
  if (!collectionKey || applied.status !== 'complete') return { status: 'blocked', collectionName, collectionKey, created: applied.summary.created ?? 0, reused: applied.summary.reused ?? 0, report: 'pending', risks: applied.blockingIssues, metrics, ...priority };

  let note: any = null;
  if (state) note = await ctx.web.getItem(lib, state.report_note_key);
  else {
    const notes = (await notesInCollection(ctx, lib, collectionKey)).filter((item) => ownedNote(item, projectTag));
    if (notes.length === 1) note = notes[0];
  }
  let report: ProjectSyncResult['report'] = 'unchanged';
  let noteKey = keyOf(note);
  let noteVersion = versionOf(note);
  const skipNoteUpdate = reportNoteManuallyModified && !input.confirmReportOverwrite;
  const warnings: string[] = [];
  if (reportNoteManuallyModified) warnings.push('report-note-manually-modified');
  if (!note) {
    const written = await ctx.web.writeItems(lib, [{ itemType: 'note', note: reportHtml, tags: [{ tag: REPORT_TAG }, { tag: projectTag }], collections: [collectionKey] }]);
    if (written.failed.length || !written.successful[0]?.key) throw new Error(`Report Note creation failed: ${JSON.stringify(written.failed)}`);
    noteKey = written.successful[0].key; noteVersion = written.successful[0].version ?? null; report = 'created';
  } else if (!skipNoteUpdate && (!state || state.report_sha256 !== reportHash || input.confirmReportOverwrite)) {
    if (noteVersion === null) throw new Error('Report Note has no Zotero version');
    noteVersion = await ctx.web.patchItem(lib, noteKey, { note: reportHtml }, noteVersion); report = 'updated';
  }
  // Always re-fetch after write so report_note_sha256 matches Zotero's stored HTML,
  // not the write-response echo (#21).
  const savedNote = await ctx.web.getItem(lib, noteKey);
  noteVersion = versionOf(savedNote);
  const receipt = validateImportReceipt(JSON.parse(await readFile(applied.receiptPath!, 'utf8')));
  const syncedItems: ProjectSyncState['synced_items'] = { ...state?.synced_items };
  const actionsById = new Map(classified.actions.map((action) => [action.evidence_id, action]));
  for (const result of receipt.results) {
    if (!['created', 'reused'].includes(result.outcome) || !result.zotero_key) continue;
    const action = actionsById.get(result.evidence_id)!;
    const previous = action.match?.managed_priority_tag;
    const canManage = action.decision === 'create' || action.match?.existing_priority_tags?.length === 0 || previous;
    const level = canManage && action.priority_recommendation ? action.priority_recommendation.level : previous ? Number(previous.slice(-1)) as 1 | 2 | 3 : undefined;
    syncedItems[result.evidence_id] = { item_key: result.zotero_key, version: result.zotero_version, ...(level ? { managed_priority: level } : {}) };
  }
  const noteHtml = String(dataOf(savedNote).note ?? '');
  const nextState: ProjectSyncState = {
    schema_version: '1.1', project_slug: input.projectSlug, library: lib, collection_name: collectionName, collection_key: collectionKey,
    report_note_key: noteKey, report_note_version: noteVersion,
    // report_sha256 tracks the local rendered markdown; report_note_sha256 tracks
    // the re-fetched Zotero note HTML (normalized) so the two are never confused.
    report_sha256: reportHash,
    report_note_sha256: skipNoteUpdate ? (state?.report_note_sha256 ?? noteContentHash(noteHtml)) : noteContentHash(noteHtml),
    evidence_sha256: evidenceHash,
    synced_evidence_ids: [...new Set([...(state?.synced_evidence_ids ?? []), ...Object.keys(syncedItems), ...selectedIds])].sort(), synced_items: syncedItems, updated_at: new Date().toISOString(),
  };
  await writeProjectState(statePath, nextState);
  return {
    status: 'complete', collectionName, collectionKey,
    created: applied.summary.created ?? 0, reused: applied.summary.reused ?? 0, unchanged: applied.summary.unchanged ?? 0,
    report, risks: warnings, metrics, ...priority,
  };
}
