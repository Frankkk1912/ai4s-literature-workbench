import { describe, expect, it } from 'vitest';
import {
  dehyphenateLineBreaks,
  normalizeForMatch,
  normalizeForMatchWithOffsets,
  normalizeQuoteNeedle,
} from '../../../src/features/review/text-layer.js';
import { tokenize } from '../../../src/features/search/tokenize.js';

describe('normalizeForMatch', () => {
  it.each([
    ['   Ａﬃ \t cafe\u0301　①  ', 'Affi café 1'],
    ['The exam- \r\n  ple was “stable” – even in ‘cold’ conditions.', 'The example was "stable" - even in \'cold\' conditions.'],
    ['‘’‚‛′ “ ” „ ‟ ″ ‐‑‒–—―−', '\'\'\'\'\' " " " " " -------'],
    ['twelve –\n fourteen', 'twelve - fourteen'],
    ['  心 力\n衰 竭 ， 随 访 。   ', '心力衰竭,随访。'],
    ['  心 力 「 模 型 」 日 本 語  한 글  ', '心力「模型」日本語한글'],
    ['English 心 力 Latin', 'English 心力 Latin'],
    ['\uffa1\uffc2', '가'],
    ['\n\t', ''],
  ])('normalizes %j with and without a source map', (raw, expected) => {
    expect(normalizeForMatch(raw)).toBe(expected);
    expect(normalizeForMatchWithOffsets(raw).text).toBe(expected);
  });

  it('dehyphenates PDF line breaks and trims a trailing soft hyphen on quote needles (#12)', () => {
    expect(dehyphenateLineBreaks('Lysis Buf-\nfer')).toBe('Lysis Buffer');
    expect(normalizeQuoteNeedle('Lysis Buf-')).toBe('Lysis Buf');
    expect(normalizeQuoteNeedle('Lysis Buf-\nfer')).toBe('Lysis Buffer');
    expect(normalizeQuoteNeedle('their left ventricu-')).toBe('their left ventricu');
  });

  it('maps expanded glyphs, composed characters, and deleted breaks back to UTF-16 slices', () => {
    const raw = '  𠀀 字\tﬃ cafe\u0301 exam-\nple ';
    const { text, starts, ends } = normalizeForMatchWithOffsets(raw);
    expect(text).toBe('𠀀字 ffi café example');
    for (const [normalized, original] of [
      ['𠀀字', '𠀀 字'], ['ffi', 'ﬃ'], ['é', 'e\u0301'], ['example', 'exam-\nple'],
    ]) {
      const i = text.indexOf(normalized!);
      expect(raw.slice(starts[i], ends[i + normalized!.length - 1])).toBe(original);
    }
  });
});

describe('CJK tokenization', () => {
  it('emits unigrams and bigrams, including supplementary Han', () => {
    expect(tokenize('心力衰竭')).toEqual(['心', '力', '衰', '竭', '心力', '力衰', '衰竭']);
    expect(tokenize('𠀀字')).toEqual(['𠀀', '字', '𠀀字']);
  });

  it('keeps the original Latin and numeric rules for English and mixed input', () => {
    expect(tokenize('The G3 sample, A/B at 7.8 and 2026 with neural-networks')).toEqual([
      'g3', 'sample', '2026', 'neural', 'networks',
    ]);
    expect(tokenize('The PCR2数据 in 2026, かな カナ 한글')).toEqual([
      'pcr2', '数', '据', '数据', '2026', 'か', 'な', 'かな', 'カ', 'ナ', 'カナ', '한', '글', '한글',
    ]);
  });
});
