import { CJK_CHARACTERS } from '../search/tokenize.js';

const CJK = `[${CJK_CHARACTERS}]`;
// Include the ASCII forms produced by NFKC, e.g. the fullwidth comma becomes ",".
const CJK_PUNCTUATION = String.raw`[、。，！？；：・「」『』【】《》〈〉〔〕〝〞“”‘’…,.!?;:()\[\]"']`;
const CJK_SPACE = `(?<=${CJK})\\s+(?=${CJK}|${CJK_PUNCTUATION})|(?<=${CJK_PUNCTUATION})\\s+(?=${CJK})`;
const CJK_INLINE_SPACE = new RegExp(CJK_SPACE.replaceAll(String.raw`\s`, String.raw`[^\S\r\n]`), 'gu');

const HYPHENATED_BREAK = String.raw`(?<=\p{Script=Latin})[-‐‑\u00ad][^\S\r\n]*(?:\r\n?|\n)[^\S\r\n]*(?=\p{Script=Latin})`;
const BREAK_OR_CJK_SPACE = new RegExp(`${HYPHENATED_BREAK}|${CJK_SPACE}`, 'gu');
/** Soft end-of-line hyphen left on a pasted quote fragment (e.g. "Lysis Buf-"). */
const TRAILING_SOFT_HYPHEN = /(?<=\p{Script=Latin})[-‐‑\u00ad]\s*$/u;
const SINGLE_QUOTES = /[‘’‚‛′‵]/gu;
const DOUBLE_QUOTES = /[“”„‟″‶]/gu;
const FORMATTING = /[‐‑‒–—―−]|\s+/gu;
const GRAPHEMES = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

/** Join Latin hyphen + line break so both sides of locateQuote see the same form. */
export function dehyphenateLineBreaks(text: string): string {
  return text.replace(new RegExp(HYPHENATED_BREAK, 'gu'), '');
}

function replacement(value: string): string {
  return /^\s/.test(value) ? ' ' : '-';
}

function unifyQuotes(text: string): string {
  // Do this before NFKC, which would fold double prime to two single primes.
  return text.replace(SINGLE_QUOTES, "'").replace(DOUBLE_QUOTES, '"');
}

export interface NormalizedText {
  text: string;
  /** Inclusive source start and exclusive source end for each normalized UTF-16 code unit. */
  starts: number[];
  ends: number[];
}

/** Keep line structure in extracted text while removing artificial inline CJK spaces. */
export function removeInlineCjkSpaces(text: string): string {
  return text.replace(CJK_INLINE_SPACE, '');
}

export function normalizeForMatch(text: string): string {
  return unifyQuotes(text).normalize('NFKC').replace(BREAK_OR_CJK_SPACE, '').replace(FORMATTING, replacement).trim();
}

/** Normalize for match, then drop a trailing soft hyphen from a truncated PDF fragment. */
export function normalizeQuoteNeedle(text: string): string {
  return normalizeForMatch(text).replace(TRAILING_SOFT_HYPHEN, '');
}

function normalizeUnicodeWithOffsets(text: string): NormalizedText {
  const pieces: string[] = [];
  const starts: number[] = [];
  const ends: number[] = [];

  const append = (value: string, start: number, end: number) => {
    pieces.push(value);
    for (let i = 0; i < value.length; i++) {
      starts.push(start);
      ends.push(end);
    }
  };

  let pending = '';
  let start = 0;
  for (const { segment, index } of GRAPHEMES.segment(text)) {
    const current = segment.normalize('NFKC');
    const joined = pending + current;
    const normalized = joined.normalize('NFKC');
    // Compatibility folding can compose across grapheme boundaries, e.g. halfwidth Hangul.
    if (normalized !== joined) {
      pending = normalized;
    } else {
      append(pending, start, index);
      pending = current;
      start = index;
    }
  }
  append(pending, start, text.length);
  return { text: pieces.join(''), starts, ends };
}

function replaceWithOffsets(
  source: NormalizedText,
  pattern: RegExp,
  replace: (value: string) => string,
): NormalizedText {
  const pieces: string[] = [];
  const starts: number[] = [];
  const ends: number[] = [];
  let cursor = 0;
  for (const match of source.text.matchAll(pattern)) {
    const start = match.index;
    const end = start + match[0].length;
    pieces.push(source.text.slice(cursor, start));
    for (let i = cursor; i < start; i++) {
      starts.push(source.starts[i]!);
      ends.push(source.ends[i]!);
    }
    const value = replace(match[0]);
    if (value) {
      pieces.push(value);
      starts.push(source.starts[start]!);
      ends.push(source.ends[end - 1]!);
    }
    cursor = end;
  }
  pieces.push(source.text.slice(cursor));
  for (let i = cursor; i < source.text.length; i++) {
    starts.push(source.starts[i]!);
    ends.push(source.ends[i]!);
  }
  return { text: pieces.join(''), starts, ends };
}

export function normalizeForMatchWithOffsets(text: string): NormalizedText {
  const unicode = normalizeUnicodeWithOffsets(unifyQuotes(text));
  const joined = replaceWithOffsets(unicode, BREAK_OR_CJK_SPACE, () => '');
  const formatted = replaceWithOffsets(joined, FORMATTING, replacement);
  const start = formatted.text.length - formatted.text.trimStart().length;
  const end = formatted.text.trimEnd().length;
  return {
    text: formatted.text.slice(start, end),
    starts: formatted.starts.slice(start, end),
    ends: formatted.ends.slice(start, end),
  };
}

export function normalizeForAlignment(text: string): NormalizedText {
  return replaceWithOffsets(normalizeForMatchWithOffsets(text), / /g, () => '');
}
