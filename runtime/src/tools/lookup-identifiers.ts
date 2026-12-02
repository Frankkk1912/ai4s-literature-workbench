import { z } from 'zod';
import type { ToolDefinition } from '../registry/registry.js';
import { ok } from '../registry/registry.js';
import { libraryIdentifierIndex } from '../features/scholar/library-dois.js';

const MAX_IDENTIFIERS = 50;

type ParsedIdentifier = { kind: 'doi'; value: string } | { kind: 'pmid'; value: string };

/**
 * Classify one identifier exactly, never as a keyword: a DOI (bare, `doi:`
 * prefixed, or a doi.org/dx.doi.org URL), else a PMID (bare digits or
 * `pmid:`/`PMID:` prefixed), else null.
 */
function classifyIdentifier(raw: string): ParsedIdentifier | null {
  const text = raw.trim();
  if (!text) return null;
  const lowered = text.toLowerCase();
  const doi = lowered
    .replace(/^https?:\/\/(?:dx\.)?doi\.org\//, '')
    .replace(/^doi:\s*/, '')
    .replace(/[\s.,;]+$/, '');
  // Registrant codes vary in length; anything shaped like 10.<digits>/<suffix>
  // is treated as a DOI candidate, and unknown ones simply do not match.
  if (/^10\.\d+\/\S+$/.test(doi)) return { kind: 'doi', value: doi };
  const pmid = text
    .replace(/^https?:\/\/pubmed\.ncbi\.nlm\.nih\.gov\/(\d+)\/?$/i, '$1')
    .replace(/^pmid\s*[:#]?\s*/i, '')
    .replace(/[\s.,;]+$/, '');
  if (/^\d{1,9}$/.test(pmid)) return { kind: 'pmid', value: pmid };
  return null;
}

const lookupIdentifiers: ToolDefinition = {
  name: 'zotero_lookup_identifiers',
  title: 'Check which DOI/PMID identifiers are already in the library',
  description:
    'Read-only exact-identifier presence check against the default Zotero library: pass a batch of DOIs and/or PMIDs (up to 50) and get, per identifier, whether it is already saved and the matching item (key, title, itemType) or not found. DOIs may be bare (`10.1038/abc`), `doi:`-prefixed, or doi.org/dx.doi.org URLs; PMIDs may be bare digits or `pmid:`-prefixed. Matching is exact after normalization (normalized DOI, digit PMID) against the items\' stored DOI field and `PMID:` Extra lines — never keyword search. Use this whenever you need to know whether specific papers are already in the library, instead of firing repeated `zotero_search_items` keyword queries that can miss exact IDs; `plan-import` and project-sync still deduplicate on their own, so this lookup is for reporting and confirmation, not a gate you must pass first. It scans top-level items of the default library in pages, reuses a cached snapshot while the library version is unchanged, and never writes anything.',
  inputSchema: {
    identifiers: z
      .array(z.string())
      .min(1)
      .max(MAX_IDENTIFIERS)
      .describe('DOIs and/or PMIDs to check, in any of the accepted forms.'),
  },
  annotations: { readOnlyHint: true, openWorldHint: false },
  handler: async (args: { identifiers: string[] }, ctx) => {
    const index = await libraryIdentifierIndex(ctx);
    const results = args.identifiers.map((raw) => {
      const parsed = classifyIdentifier(raw);
      if (!parsed) {
        return { identifier: raw, type: 'invalid' as const, found: false, item: null };
      }
      const entry = parsed.kind === 'doi' ? index.dois.get(parsed.value) : index.pmids.get(parsed.value);
      return {
        identifier: raw,
        normalized: parsed.value,
        type: parsed.kind,
        found: entry !== undefined,
        item: entry ? { key: entry.key, title: entry.title, itemType: entry.itemType } : null,
      };
    });
    const found = results.filter((result) => result.found).length;
    const total = results.length;
    const summary =
      found === 0
        ? `None of the ${total} identifier(s) are in the library.`
        : found === total
          ? `All ${total} identifier(s) are already in the library.`
          : `${found} of ${total} identifier(s) are already in the library.`;
    return ok({ results, found, total }, summary);
  },
};

export default lookupIdentifiers;
