import { basename, join } from 'node:path';
import type { BbtClient } from '../../api/bbt-client.js';
import type { LibraryRef } from '../../api/web-client.js';
import { cslJsonItems, formatCitationClusters, type ClusterItem } from '../citation/citeproc-engine.js';
import { BUNDLED_LOCALES } from '../citation/styles.js';
import type { ToolContext } from '../../registry/registry.js';
import { bibliographyAuditTable, reviewBibliographyAudit } from './bibliography-audit.js';
import { createReviewDocx } from './docx.js';
import { parseDraftMarkers, type DraftMarker } from './draft-markers.js';
import { loadDraftSources, resolveDraftReference } from './draft-sources.js';
import { encodeScanRtf, odfScanMarker, pandocCitekeys, rtfScanCitation, stripMarkdownForScan } from './export-markers.js';
import { withReviewWrite, writeReviewFile } from './project.js';
import { field, itemData, literatureItem, pubmedId } from './zotero-items.js';

export const REVIEW_EXPORT_FORMATS = ['markdown', 'docx', 'pandoc', 'rtf_scan', 'odf_scan'] as const;

export interface ExportOptions {
  format: typeof REVIEW_EXPORT_FORMATS[number];
  style?: string;
  locale?: string;
}

type ExportContext = Pick<ToolContext, 'router' | 'capabilities' | 'styles'> & { bbt?: BbtClient };

function citationLocale(name: string): keyof typeof BUNDLED_LOCALES {
  const locale = name.trim().toLowerCase();
  if (locale === 'zh-cn') return 'zh-CN';
  if (locale === 'en-us') return 'en-US';
  throw new Error('Supported review export locales are zh-CN and en-US.');
}

function zoteroItemUri(library: LibraryRef, key: string, item: any, ctx: ExportContext): string {
  if (library.type === 'group') return `http://zotero.org/groups/${library.id}/items/${key}`;
  if (library.id > 0) return `http://zotero.org/users/${library.id}/items/${key}`;

  // The desktop router uses library 0. Zotero returns the synced user ID in
  // the item response when it knows it. The Word integration resolves users/0
  // in the local personal library and canonicalizes the URI on refresh.
  const id = item.library?.id || ctx.capabilities.cloud?.userID;
  return `http://zotero.org/users/${Number.isSafeInteger(id) && id > 0 ? id : 0}/items/${key}`;
}

function renderMarkers(draft: string, markers: DraftMarker[], citations: string[]) {
  let cursor = 0;
  return markers.map((marker, index) => {
    const before = draft.slice(cursor, marker.start);
    cursor = marker.end;
    return before + citations[index];
  }).join('') + draft.slice(cursor);
}

/** Normalize citeproc bibliography rows for markdown export (#27). */
export function polishBibliographyEntry(entry: string, locale: string): string {
  let text = entry.replace(/<\/?div\b[^>]*>/gu, '').replace(/\s*\n\s*/gu, ' ').trim();
  // Vancouver often emits "1.Author" with no space after the number.
  text = text.replace(/^(\d+)\.(?=\S)/u, '$1. ');
  if (locale === 'zh-CN') {
    text = text
      .replace(/\s*[\[【]网际网络[\]】]/gu, '')
      .replace(/\s*[\[【]Internet[\]】]/giu, '')
      .replace(/\s*载于:\s*/gu, ' ')
      .replace(/\s*Retrieved from:\s*/giu, ' ');
  }
  return text.replace(/\s{2,}/gu, ' ').trim();
}

export async function exportReviewDraft(directory: string, draft: string, options: ExportOptions, ctx: ExportContext) {
  return withReviewWrite(directory, async () => {
    const sources = await loadDraftSources(directory);
    const styleId = ctx.styles.resolveId(options.style ?? sources.project.citation.style);
    const locale = citationLocale(options.locale ?? sources.project.citation.locale);
    const markers = parseDraftMarkers(draft);
    const clusters: ClusterItem[][] = markers.map((marker) => {
      const cluster = new Map<string, ClusterItem>();
      for (const reference of marker.references) {
        const result = resolveDraftReference(reference, sources);
        if ('code' in result) {
          throw new Error(`Cannot export citation ${reference.key} at line ${marker.line}, column ${marker.column} (${result.code}). Run review_verify_draft.`);
        }
        const id = result.item.item_key;
        // #26: when the marker has no locator but the card has an exact page label, auto-fill.
        const autoLocator = !reference.locator
          && result.card?.page_source === 'exact'
          && result.card.page_label
          ? String(result.card.page_label)
          : undefined;
        const locator = reference.locator ?? autoLocator;
        const item: ClusterItem = locator ? { id, locator, label: 'page' } : { id };
        cluster.set(JSON.stringify([id, locator]), item);
      }
      return [...cluster.values()];
    });

    const isScan = options.format === 'rtf_scan' || options.format === 'odf_scan';
    const styleXml = isScan ? undefined : await ctx.styles.fetchStyle(styleId);
    const library = sources.project.library;
    const keys = new Set(clusters.flatMap((cluster) => cluster.map((item) => item.id)));
    const items = new Map<string, Record<string, unknown>>();
    const data = new Map<string, Record<string, unknown>>();
    const uris = new Map<string, string>();
    let libraryName: string | undefined;
    for (const key of keys) {
      // Ask Zotero's own CSL-JSON translator through the same local/web
      // router as corpus build, so desktop and group libraries agree.
      const item = await ctx.router.getItem(key, { library, include: 'data,csljson' });
      if (!literatureItem(item)) throw new Error(`Zotero item ${key} is missing or unavailable.`);
      const [metadata] = cslJsonItems(item.csljson);
      if (!metadata || typeof metadata !== 'object' || !('type' in metadata) || typeof metadata.type !== 'string') {
        throw new Error(`Zotero returned no CSL-JSON metadata for ${key}.`);
      }
      const raw = itemData(item);
      const pmid = pubmedId(metadata, raw);
      items.set(key, { ...metadata, id: key, ...(pmid ? { PMID: pmid } : {}) });
      data.set(key, raw);
      libraryName ??= field(item.library?.name);
      if (options.format === 'docx' || options.format === 'odf_scan') uris.set(key, zoteroItemUri(library, key, item, ctx));
    }

    const extension = { markdown: 'md', docx: 'docx', pandoc: 'pandoc.md', rtf_scan: 'rtf', odf_scan: 'odf-scan.md' }[options.format];
    const base = join(directory, 'exports', `draft.${styleId}`);
    const path = `${base}.${extension}`;
    const audit_path = `${path}.audit.md`;
    const bibliography_audit = await reviewBibliographyAudit(directory, draft, sources, markers, clusters, items, data);
    const summary = {
      path, format: options.format, style: styleId, style_id: styleId, locale,
      citation_count: markers.length, reference_count: keys.size, audit_path, bibliography_audit,
    };
    const writeAudit = () => writeReviewFile(audit_path, bibliographyAuditTable(bibliography_audit));

    if (options.format === 'pandoc') {
      const citekeys = await pandocCitekeys([...keys], library, ctx.bbt, libraryName);
      const bibliography_path = `${base}.pandoc.csl.json`;
      const csl_path = `${base}.pandoc.csl`;
      const command = `pandoc --citeproc --bibliography=${basename(bibliography_path)} --csl=${basename(csl_path)} -M lang=${locale} ${basename(path)} -o review.docx`;
      const citations = clusters.map((cluster) =>
        '[' + cluster.map(({ id, locator }) => `@${citekeys.get(id)}${locator ? `, p. ${locator}` : ''}`).join('; ') + ']');
      const content = renderMarkers(draft, markers, citations).trimEnd() + `\n\n<!-- From this directory, run: ${command} -->\n`;
      const bibliography = [...items].map(([key, metadata]) => ({ ...metadata, id: citekeys.get(key) }));
      await writeReviewFile(bibliography_path, JSON.stringify(bibliography, null, 2) + '\n');
      await writeReviewFile(csl_path, styleXml!);
      await writeAudit();
      await writeReviewFile(path, content);
      return { ...summary, content, bibliography_path, csl_path, command, citekeys: Object.fromEntries(citekeys) };
    }

    if (isScan) {
      const rtf = options.format === 'rtf_scan';
      const citations = clusters.map((cluster) => rtf
        ? '{' + cluster.map((item) => rtfScanCitation(item, items.get(item.id)!)).join('; ') + '}'
        : cluster.map((item) => odfScanMarker(item, items.get(item.id)!, uris.get(item.id)!)).join(' '));
      const rendered = stripMarkdownForScan(renderMarkers(draft, markers, citations).trimEnd()) + '\n';
      const content = rtf ? encodeScanRtf(rendered) : rendered;
      await writeAudit();
      await writeReviewFile(path, content);
      return { ...summary, content };
    }

    const engineOptions = { items, clusters, styleXml: styleXml!, locales: BUNDLED_LOCALES, locale };
    const rendered = formatCitationClusters({ ...engineOptions, format: 'html' });
    const heading = locale === 'zh-CN' ? '参考文献' : 'References';
    if (options.format === 'docx') {
      const formatted = formatCitationClusters({ ...engineOptions, format: 'rtf' });
      const docx = createReviewDocx({
        draft, markers, clusters, items, uris, heading, styleId, locale,
        citations: rendered.citations, formattedCitations: formatted.citations, entries: rendered.entries,
      });
      await writeAudit();
      await writeReviewFile(path, docx);
      return summary;
    }

    const inText = renderMarkers(draft, markers, rendered.citations);
    const references = rendered.entries.map((entry) => polishBibliographyEntry(entry, locale));
    const content = inText.trimEnd() + (references.length ? `\n\n## ${heading}\n\n${references.join('\n\n')}` : '') + '\n';
    await writeAudit();
    await writeReviewFile(path, content);
    return { ...summary, content };
  });
}
