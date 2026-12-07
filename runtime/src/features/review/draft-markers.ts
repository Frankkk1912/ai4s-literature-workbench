export interface DraftReference {
  kind: 'card' | 'item' | 'pmid' | 'doi' | 'no_citation' | 'invalid';
  key: string;
  locator?: string;
}

interface DraftPosition {
  start: number;
  line: number;
  column: number;
}

export interface DraftMarker extends DraftPosition {
  end: number;
  text: string;
  references: DraftReference[];
}

export interface DraftSentence extends DraftPosition {
  paragraph_start: number;
  text: string;
  prose: string;
  markers: DraftMarker[];
}

const MARKER = /[\[［][^\S\r\n]*[@＠][^\[［\]］\r\n]*[\]］]/gu;
const INLINE_PMID = /\bPMID\s*[:：]?\s*(\d{5,9})\b/giu;
const INLINE_DOI = /\b(?:doi\s*:\s*|https?:\/\/(?:dx\.)?doi\.org\/)(10\.\d{4,9}\/[^\s\]］）,;，；>]+)/giu;
const LOCATOR = /^(?:pp?(?:\.\s*|\s+)|pages?\s+|第\s*)?([\p{L}\p{N}]+?(?:\s*[-‐‑–—−]\s*[\p{L}\p{N}]+?)?)(?:\s*页)?$/iu;
const SEGMENTER = new Intl.Segmenter('en', { granularity: 'sentence' });
const NEWLINE = /\r\n?|\n/g;
const HEADING = /^ {0,3}#{1,6}(?:[ \t]+|$)/u;
const LIST_PREFIX = /^(?: {0,3}>[ \t]*)*(?: {0,3}(?:[-+*]|\d+[.)])[ \t]+)?/u;

function normalizeDoiKey(value: string): string {
  return value.replace(/^https?:\/\/(?:dx\.)?doi\.org\//i, '').replace(/[.\s]+$/u, '').toLowerCase();
}

function reference(text: string): DraftReference {
  const match = /^@\s*([^,;\s]+)(?:\s*,\s*(.*))?$/u.exec(text.trim());
  const key = match?.[1] ?? text.trim().replace(/^@/u, '');
  const locator = match?.[2]?.trim().match(LOCATOR)?.[1]?.replace(/\s*[-‐‑–—−]\s*/gu, '–');
  if (!match || (match[2] !== undefined && !locator)) return { kind: 'invalid', key };
  // Deliberate uncited reasoning / inference sentence (#18 顺带 / #24).
  if (/^no[-_]?citation$/iu.test(key)) return { kind: 'no_citation', key: 'no-citation' };
  if (/^EC-[A-Z0-9]+-\d{4}$/u.test(key) && !key.endsWith('-0000')) return { kind: 'card', key, locator };
  const pmid = key.match(/^pmid:(\d{5,9})$/iu)?.[1];
  if (pmid) return { kind: 'pmid', key: pmid, ...(locator ? { locator } : {}) };
  const doi = key.match(/^doi:(10\.\d+\/.+)$/iu)?.[1];
  if (doi) return { kind: 'doi', key: normalizeDoiKey(doi), ...(locator ? { locator } : {}) };
  const itemKey = key.replace(/^item:/iu, '');
  if (/^[A-Z0-9]+$/u.test(itemKey)) return { kind: 'item', key: itemKey, locator };
  return { kind: 'invalid', key };
}

function linePositions(draft: string) {
  const starts = [0, ...Array.from(draft.matchAll(NEWLINE), (match) => match.index + match[0].length)];
  return (start: number): DraftPosition => {
    let line = 0;
    let end = starts.length;
    while (line + 1 < end) {
      const middle = Math.floor((line + end) / 2);
      if (starts[middle]! <= start) line = middle;
      else end = middle;
    }
    return { start, line: line + 1, column: start - starts[line]! + 1 };
  };
}

// Ignore Markdown code examples while preserving source offsets for diagnostics.
export function maskCode(draft: string): string {
  let fence: string | undefined;
  return draft.split(/(\r\n?|\n)/u).map((line, index) => {
    if (index % 2) return line;
    const run = /^ {0,3}(`{3,}|~{3,})(.*)$/u.exec(line);
    if (!fence && run) fence = run[1]!;
    else if (fence && run?.[1]?.startsWith(fence) && !run[2]?.trim()) {
      fence = undefined;
      return ' '.repeat(line.length);
    }
    if (fence) return ' '.repeat(line.length);
    return line.replace(/(?<!`)(`+)(?!`).*?(?<!`)\1(?!`)/gu, (code) => ' '.repeat(code.length));
  }).join('');
}

export function maskComments(draft: string): string {
  return draft.replace(/<!--[\s\S]*?(?:-->|$)/gu,
    (comment) => comment.replace(/[^\r\n]+/gu, (line) => ' '.repeat(line.length)));
}

function scanBracketMarkers(draft: string, masked: string, position: ReturnType<typeof linePositions>): DraftMarker[] {
  return Array.from(masked.matchAll(MARKER), (match) => {
    const end = match.index + match[0].length;
    const text = draft.slice(match.index, end);
    const references = text.slice(1, -1).normalize('NFKC').replaceAll('、', ',').split(';').map(reference);
    return { ...position(match.index), end, text, references };
  });
}

/** Mask already-recognized bracket citations so inline PMID/DOI scans do not double-count them. */
function maskMarkers(masked: string, markers: DraftMarker[]): string {
  if (!markers.length) return masked;
  const chars = [...masked];
  for (const marker of markers) {
    for (let index = marker.start; index < marker.end; index++) {
      if (chars[index] !== '\n' && chars[index] !== '\r') chars[index] = ' ';
    }
  }
  return chars.join('');
}

function scanInlineIdentifiers(
  draft: string,
  masked: string,
  position: ReturnType<typeof linePositions>,
): DraftMarker[] {
  const markers: DraftMarker[] = [];
  for (const match of masked.matchAll(INLINE_PMID)) {
    const end = match.index + match[0].length;
    markers.push({
      ...position(match.index), end, text: draft.slice(match.index, end),
      references: [{ kind: 'pmid', key: match[1]! }],
    });
  }
  for (const match of masked.matchAll(INLINE_DOI)) {
    const end = match.index + match[0].length;
    markers.push({
      ...position(match.index), end, text: draft.slice(match.index, end),
      references: [{ kind: 'doi', key: normalizeDoiKey(match[1]!) }],
    });
  }
  return markers;
}

function scanMarkers(draft: string, masked: string, position: ReturnType<typeof linePositions>): DraftMarker[] {
  const bracket = scanBracketMarkers(draft, masked, position);
  const inline = scanInlineIdentifiers(draft, maskMarkers(masked, bracket), position);
  return [...bracket, ...inline].sort((a, b) => a.start - b.start || a.end - b.end);
}

export function parseDraftMarkers(draft: string): DraftMarker[] {
  return scanMarkers(draft, maskCode(draft), linePositions(draft));
}

function paragraphRanges(masked: string): Array<[number, number]> {
  const ranges: Array<[number, number]> = [];
  let start = 0;
  let cursor = 0;
  for (const line of masked.split(/(?<=\n)|(?<=\r)(?!\n)/u)) {
    const end = cursor + line.length;
    const prefix = LIST_PREFIX.exec(line)![0];
    if (!line.trim() || HEADING.test(line) || prefix.trim()) {
      if (cursor > start) ranges.push([start, cursor]);
      if (HEADING.test(line)) ranges.push([cursor, end]);
      start = HEADING.test(line) || !line.trim() ? end : cursor;
    }
    cursor = end;
  }
  if (cursor > start) ranges.push([start, cursor]);
  return ranges;
}

export function segmentDraft(draft: string, options: { ignoreComments?: boolean; joinWrappedLines?: boolean } = {}): DraftSentence[] {
  const position = linePositions(draft);
  const codeMasked = maskCode(draft);
  const masked = options.ignoreComments ? maskComments(codeMasked) : codeMasked;
  const markers = scanMarkers(draft, masked, position);
  const sentences: DraftSentence[] = [];
  let nextMarker = 0;
  for (const [start, end] of paragraphRanges(masked)) {
    const paragraphMarkers: DraftMarker[] = [];
    while (markers[nextMarker] && markers[nextMarker]!.start < end) {
      paragraphMarkers.push(markers[nextMarker++]!);
    }
    const paragraph = masked.slice(start, end);
    const maskedProse = [...paragraphMarkers, { start: end, end }].map((marker, i) => {
      const from = paragraphMarkers[i - 1]?.end ?? start;
      return masked.slice(from, marker.start) + ' '.repeat(marker.end - marker.start);
    }).join('');
    // A soft line break inside a Markdown paragraph can wrap a claim before its citation.
    const prose = options.joinWrappedLines ? maskedProse.replace(/[\r\n]/gu, ' ') : maskedProse;
    // Periods in common abbreviations should not orphan the claim that follows.
    const boundaryText = prose.replace(/\b(?:e\.g\.|i\.e\.|et al\.|(?:figs?|refs?|eqs?|vs|dr|mr|ms|prof|no)\.)/giu,
      (abbreviation) => abbreviation.replaceAll('.', '·'));
    const heading = HEADING.test(paragraph);
    const ranges = heading ? [{ index: 0, segment: boundaryText }] : SEGMENTER.segment(boundaryText);
    let markerIndex = 0;
    for (const { index, segment } of ranges) {
      const leading = prose.slice(index, index + segment.length).search(/\S/u);
      const sentenceStart = start + index;
      const sentenceEnd = sentenceStart + segment.length;
      const attached: DraftMarker[] = [];
      while (paragraphMarkers[markerIndex] && paragraphMarkers[markerIndex]!.start < sentenceEnd) {
        attached.push(paragraphMarkers[markerIndex++]!);
      }
      if (leading < 0 && !attached.length) continue;
      const first = Math.min(leading < 0 ? sentenceEnd : sentenceStart + leading, attached[0]?.start ?? sentenceEnd);
      const text = draft.slice(first, sentenceEnd).trimEnd();
      const visible = prose.slice(index, index + segment.length).replace(LIST_PREFIX, '').trim();
      sentences.push({
        ...position(first), paragraph_start: start, text, prose: heading ? '' : visible, markers: attached,
      });
    }
  }
  return sentences;
}
