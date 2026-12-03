import { join } from 'node:path';
import type { LibraryRef } from '../../api/web-client.js';
import { cslJsonItems, formatCitationClusters, type ClusterItem } from '../citation/citeproc-engine.js';
import embedded from '../citation/embedded-csl.json' with { type: 'json' };
import { StyleResolver } from '../citation/styles.js';
import type { ToolContext } from '../../registry/registry.js';
import { createReviewDocx } from './docx.js';
import { parseDraftMarkers } from './draft-markers.js';
import { loadDraftSources, resolveDraftReference } from './draft-sources.js';
import { withReviewWrite, writeReviewFile } from './project.js';
import { literatureItem } from './zotero-items.js';

const STYLES = {
  vancouver: 'nlm-citation-sequence',
  'china-national-standard-gb-t-7714-2015-numeric': 'china-national-standard-gb-t-7714-2015-numeric',
  apa: 'apa',
} as const;

const LOCALES = { 'en-US': embedded['en-US'].xml, 'zh-CN': embedded['zh-CN'].xml };
const styleResolver = new StyleResolver();

export interface ExportOptions {
  format: 'markdown' | 'docx';
  style?: string;
  locale?: string;
}

type ExportContext = Pick<ToolContext, 'router' | 'capabilities'>;

function styleKey(name: string): keyof typeof STYLES {
  const requested = name.trim().toLowerCase();
  const id = styleResolver.resolveId(requested);
  if (id === 'vancouver' || id === STYLES.vancouver) return 'vancouver';
  if (id === 'apa' || requested === 'apa 7') return 'apa';
  if (id === STYLES['china-national-standard-gb-t-7714-2015-numeric']) return id;
  throw new Error('Supported review export styles are vancouver, china-national-standard-gb-t-7714-2015-numeric, and apa (APA 7).');
}

function citationLocale(name: string): keyof typeof LOCALES {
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

export async function exportReviewDraft(directory: string, draft: string, options: ExportOptions, ctx: ExportContext) {
  return withReviewWrite(directory, async () => {
    const sources = await loadDraftSources(directory);
    const style = styleKey(options.style ?? sources.project.citation.style);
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
        const locator = reference.locator;
        const item: ClusterItem = locator ? { id, locator, label: 'page' } : { id };
        // The numeric styles omit the locator from their layouts. A suffix
        // preserves it in the export and after refreshing the field in Zotero.
        if (locator && style !== 'apa') item.suffix = ':' + locator;
        cluster.set(JSON.stringify([id, locator]), item);
      }
      return [...cluster.values()];
    });

    const library = sources.project.library;
    const keys = new Set(clusters.flatMap((cluster) => cluster.map((item) => item.id)));
    const items = new Map<string, Record<string, unknown>>();
    const uris = new Map<string, string>();
    for (const key of keys) {
      // Ask Zotero's own CSL-JSON translator through the same local/web
      // router as corpus build, so desktop and group libraries agree.
      const item = await ctx.router.getItem(key, { library, include: 'data,csljson' });
      if (!literatureItem(item)) throw new Error(`Zotero item ${key} is missing or unavailable.`);
      const [metadata] = cslJsonItems(item.csljson);
      if (!metadata || typeof metadata !== 'object' || !('type' in metadata) || typeof metadata.type !== 'string') {
        throw new Error(`Zotero returned no CSL-JSON metadata for ${key}.`);
      }
      items.set(key, { ...metadata, id: key });
      if (options.format === 'docx') uris.set(key, zoteroItemUri(library, key, item, ctx));
    }

    const styleId = STYLES[style];
    const engineOptions = { items, clusters, styleXml: embedded[styleId].xml, locales: LOCALES, locale };
    const rendered = formatCitationClusters({ ...engineOptions, format: 'html' });
    const extension = options.format === 'markdown' ? 'md' : 'docx';
    const path = join(directory, 'exports', `draft.${style}.${extension}`);
    const heading = locale === 'zh-CN' ? '参考文献' : 'References';
    const summary = { path, format: options.format, style, style_id: styleId, locale, citation_count: markers.length, reference_count: keys.size };
    if (options.format === 'docx') {
      const formatted = formatCitationClusters({ ...engineOptions, format: 'rtf' });
      const docx = createReviewDocx({
        draft, markers, clusters, items, uris, heading, styleId, locale,
        citations: rendered.citations, formattedCitations: formatted.citations, entries: rendered.entries,
      });
      await writeReviewFile(path, docx);
      return summary;
    }

    let cursor = 0;
    const inText = markers.map((marker, index) => {
      const before = draft.slice(cursor, marker.start);
      cursor = marker.end;
      return before + rendered.citations[index];
    }).join('') + draft.slice(cursor);
    const references = rendered.entries.map((entry) => entry.replace(/<\/?div\b[^>]*>/gu, '').replace(/\s*\n\s*/gu, ' ').trim());
    const content = inText.trimEnd() + (references.length ? `\n\n## ${heading}\n\n${references.join('\n\n')}` : '') + '\n';
    await writeReviewFile(path, content);
    return { ...summary, content };
  });
}
