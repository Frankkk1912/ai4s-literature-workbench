const STOPWORDS = new Set([
  'the', 'a', 'an', 'and', 'or', 'of', 'to', 'in', 'on', 'for', 'with', 'is', 'are', 'was', 'were',
  'be', 'by', 'as', 'at', 'that', 'this', 'it', 'from', 'we', 'our', 'their', 'its', 'these', 'those',
]);

export const CJK_CHARACTERS = String.raw`\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}ー`;
const TOKEN_RUN = new RegExp(`[a-z0-9]+|[${CJK_CHARACTERS}]+`, 'gu');

/** Keep the existing Latin/digit terms and emit unigrams and bigrams for each CJK run. */
export function tokenize(text: string): string[] {
  const tokens: string[] = [];
  for (const run of text.toLowerCase().match(TOKEN_RUN) ?? []) {
    if (/^[a-z0-9]/.test(run)) {
      if (run.length > 1 && !STOPWORDS.has(run)) tokens.push(run);
      continue;
    }
    const glyphs = Array.from(run);
    for (const glyph of glyphs) tokens.push(glyph);
    for (let i = 1; i < glyphs.length; i++) tokens.push(glyphs[i - 1]! + glyphs[i]!);
  }
  return tokens;
}
