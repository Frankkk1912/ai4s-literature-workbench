import type { BbtClient } from '../../api/bbt-client.js';
import type { LibraryRef } from '../../api/web-client.js';
import type { ClusterItem } from '../citation/citeproc-engine.js';
import { field } from './zotero-items.js';

export async function pandocCitekeys(keys: string[], library: LibraryRef, bbt?: BbtClient, libraryName?: string) {
  let candidates = new Map<string, string>();
  if (bbt && keys.length) {
    try {
      const libraryId = library.type === 'group' && libraryName ? await bbt.namedLibraryId(libraryName) : undefined;
      if (library.type === 'user' || libraryId !== undefined) {
        const requestKeys = keys.map((key) => libraryId === undefined ? key : `${libraryId}:${key}`);
        const response = await bbt.citationKeyMap(requestKeys);
        candidates = new Map(keys.flatMap((key, index) => {
          const candidate = response.get(requestKeys[index]!);
          return candidate && /^[\p{L}\p{N}_](?:[\p{L}\p{M}\p{N}_.:+/-]*[\p{L}\p{M}\p{N}_])?$/u.test(candidate)
            ? [[key, candidate]] : [];
        }));
      }
    } catch {
      // Unreachable, unsynced, or old desktop Better BibTeX. CSL-JSON is still available.
    }
  }
  const counts = new Map<string, number>();
  for (const candidate of candidates.values()) counts.set(candidate, (counts.get(candidate) ?? 0) + 1);
  const result = new Map<string, string>();
  for (const [key, candidate] of candidates) if (counts.get(candidate) === 1) result.set(key, candidate);
  const taken = new Set(result.values());
  for (const key of keys) {
    if (result.has(key)) continue;
    const base = `zotero-${library.type}-${library.id}-${key}`;
    let candidate = base;
    for (let suffix = 2; taken.has(candidate); suffix++) candidate = `${base}-${suffix}`;
    result.set(key, candidate);
    taken.add(candidate);
  }
  return result;
}

function authorYear(metadata: Record<string, unknown>) {
  type Creator = { family?: string; literal?: string };
  const authors = (metadata.author ?? metadata.editor) as Creator[] | undefined;
  const first = Array.isArray(authors) ? (authors[0]?.family || authors[0]?.literal) : undefined;
  const issued = metadata.issued as { 'date-parts'?: unknown[][] } | undefined;
  const year = String(issued?.['date-parts']?.[0]?.[0] ?? '');
  return {
    author: first ? first + (authors!.length > 1 ? ' et al.' : '') : undefined,
    year: /^\d{4}$/u.test(year) ? year : undefined,
  };
}

export function odfScanMarker(item: ClusterItem, metadata: Record<string, unknown>, uri: string) {
  const { author, year } = authorYear(metadata);
  const readable = (author ?? field(metadata.title) ?? item.id).replace(/[|{}\r\n]/gu, ' ').trim();
  const locator = item.locator ? `p. ${item.locator}` : '';
  const id = uri.replace(/^http:\/\/zotero\.org\/(users|groups)\/(\d+)\/items\//u,
    (_match, type: string, id: string) => `${type === 'groups' ? 'zg' : 'zu'}:${id}:`);
  return `{ | ${readable}, ${year ?? 'n.d.'} | ${locator} | | ${id} }`;
}

export function rtfScanCitation(item: ClusterItem, metadata: Record<string, unknown>) {
  const { author, year } = authorYear(metadata);
  if (!year) throw new Error(`Zotero RTF Scan needs a four-digit year for ${item.id}. Use odf_scan for undated items.`);
  const name = author?.replace(/[^\p{L}\p{M}'’\-·\s]/gu, ' ').replace(/\s+/gu, ' ').trim();
  const title = field(metadata.title)?.replace(/[;"“”{}\r\n]/gu, ' ').replace(/\s+/gu, ' ').trim();
  const identifier = [name, title && `"${title}"`, year].filter(Boolean).join(', ');
  return identifier + (item.locator ? `, ${item.locator.replaceAll('–', '-')}` : '');
}

/**
 * Strip CommonMark heading/emphasis markers before scan export (#28).
 * Protect brace-wrapped Scannable Cite / RTF Scan citations from mutation.
 */
export function stripMarkdownForScan(text: string): string {
  const protectedSpans: string[] = [];
  const masked = text.replace(/\{[^{}\r\n]*\}/gu, (span) => {
    protectedSpans.push(span);
    return `\u0000SCAN${protectedSpans.length - 1}\u0000`;
  });
  const stripped = masked
    .replace(/^ {0,3}#{1,6}[ \t]+/gmu, '')
    .replace(/(?<![\p{L}\p{N}*_])((?:\*{1,3}|_{1,3}))(?=\S)(.+?)(?<=\S)\1(?![*_])/gu, '$2');
  return stripped.replace(/\u0000SCAN(\d+)\u0000/gu, (_match, index) => protectedSpans[Number(index)]!);
}

export function encodeScanRtf(text: string) {
  // RTF Unicode escape values are signed UTF-16 code units, including surrogate pairs.
  const body = text.replace(/\r\n?|\n|[\\{}\t]|[^\x20-\x7e]/g, (character) => {
    if (character === '\t') return '\\tab ';
    if (character.startsWith('\r') || character === '\n') return '\\par\n';
    if (character === '\\' || character === '{' || character === '}') return '\\' + character;
    const code = character.charCodeAt(0);
    return `\\u${code > 32767 ? code - 65536 : code}?`;
  });
  return `{\\rtf1\\ansi\\uc1\n${body}\n}\n`;
}
