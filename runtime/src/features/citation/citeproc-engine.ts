import CSL from 'citeproc';

export interface FormatOptions {
  items: any[];
  styleXml: string;
  localeXml: string;
  format?: 'html' | 'text' | 'rtf';
}

export interface FormatResult {
  bibliography: string;
  entries: string[];
}

/** Format a CSL-JSON item list into a bibliography using citeproc-js. */
export function formatBibliography(opts: FormatOptions): FormatResult {
  // Defensive: accept a bare array or a { items: [...] } wrapper (Zotero csljson shape).
  const items: any[] = Array.isArray(opts.items) ? opts.items : ((opts.items as any)?.items ?? []);
  const byId: Record<string, any> = {};
  items.forEach((it, i) => {
    const id = it.id ?? `ITEM-${i + 1}`;
    byId[id] = { ...it, id };
  });

  const sys = {
    retrieveLocale: (_lang: string) => opts.localeXml,
    retrieveItem: (id: string) => byId[id],
  };

  const engine = new CSL.Engine(sys, opts.styleXml);
  if (opts.format) engine.setOutputFormat(opts.format);
  engine.updateItems(Object.keys(byId));
  const result = engine.makeBibliography();
  const entries: string[] = result && Array.isArray(result[1]) ? result[1] : [];
  return { bibliography: entries.join('').trim(), entries };
}

/** Unwrap Zotero's CSL-JSON export, which can be an array or an object with items. */
export function cslJsonItems(value: unknown): unknown[] {
  const parsed = typeof value === 'string' ? JSON.parse(value) : value;
  if (Array.isArray(parsed)) return parsed;
  return Array.isArray(parsed?.items) ? parsed.items : [];
}

export interface ClusterItem {
  id: string;
  locator?: string;
  label?: 'page';
  suffix?: string;
}

interface ClusterOptions {
  items: Map<string, Record<string, unknown>>;
  clusters: ClusterItem[][];
  styleXml: string;
  locales: Record<string, string>;
  locale: string;
  format: 'html' | 'rtf';
}

export function formatCitationClusters(options: ClusterOptions) {
  const sys = {
    retrieveItem: (id: string) => structuredClone(options.items.get(id)),
    retrieveLocale: (lang: string) => options.locales[lang] ?? options.locales['en-US'],
  };
  const engine = new CSL.Engine(sys, options.styleXml, options.locale, true);
  engine.setOutputFormat(options.format);
  const citations: string[] = [];
  const previous: Array<[string, number]> = [];
  for (const [index, cluster] of options.clusters.entries()) {
    const citationID = String(index + 1);
    const citation = { citationID, citationItems: structuredClone(cluster), properties: { noteIndex: 0 } };
    const [, updates] = engine.processCitationCluster(citation, previous, []);
    // A subsequent citation can disambiguate an earlier one (e.g. APA year suffixes).
    for (const [position, text] of updates as Array<[number, string]>) citations[position] = text;
    previous.push([citationID, 0]);
  }
  const bibliography = engine.makeBibliography();
  const entries: string[] = bibliography ? bibliography[1] : [];
  return { citations, entries };
}
