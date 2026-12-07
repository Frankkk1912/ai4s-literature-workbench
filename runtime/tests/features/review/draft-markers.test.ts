import { describe, expect, it } from 'vitest';
import { parseDraftMarkers, segmentDraft } from '../../../src/features/review/draft-markers.js';

describe('review draft markers', () => {
  it('parses full-width and ASCII clusters, page ranges and both item-key forms with source positions', () => {
    const draft = 'Intro\r\n比较［＠EC-X-0003，p． １１８７； ＠item：ZY123］。\r[@ZY123; @EC-X-0004, pp. S4–S6]';
    const markers = parseDraftMarkers(draft);
    expect(markers).toMatchObject([
      { line: 2, column: 3, references: [
        { kind: 'card', key: 'EC-X-0003', locator: '1187' }, { kind: 'item', key: 'ZY123' },
      ] },
      { line: 3, column: 1, references: [
        { kind: 'item', key: 'ZY123' }, { kind: 'card', key: 'EC-X-0004', locator: 'S4–S6' },
      ] },
    ]);
    for (const marker of markers) expect(draft.slice(marker.start, marker.end)).toBe(marker.text);
    expect(parseDraftMarkers('[@EC-X; @item:DOI:10.3; @X, nonsense words]')[0]?.references)
      .toEqual([{ kind: 'invalid', key: 'EC-X' }, { kind: 'invalid', key: 'item:DOI:10.3' }, { kind: 'invalid', key: 'X' }]);
    expect(parseDraftMarkers('［@EC-X-0003， 第１２页］')[0]?.references[0]?.locator).toBe('12');
  });

  it('segments English and Chinese prose, ignores code, and keeps post-punctuation citations with the preceding sentence', () => {
    const draft = '# Results 2024\n\nDr. Lin found HR = 0.75 [@X, p. 12]. The value fell. [@Y] 接下来比较两组。差异显著［@Z］！\n\n`[@CODE]`\n\n```md\n[@CODE]\n```';
    expect(segmentDraft(draft).map(({ text, markers }) => [text, markers.map((marker) => marker.references[0]?.key)]))
      .toEqual([
        ['# Results 2024', []],
        ['Dr. Lin found HR = 0.75 [@X, p. 12].', ['X']],
        ['The value fell. [@Y]', ['Y']],
        ['接下来比较两组。', []],
        ['差异显著［@Z］！', ['Z']],
      ]);
    expect(segmentDraft(draft)[0]?.prose).toBe('');
  });

  it('joins soft-wrapped lines before sentence segmentation (#20)', () => {
    const wrapped = [
      '舱室复现了校准结果',
      '[@EC-ITEMA-0002]。',
    ].join('\n');
    const split = segmentDraft(wrapped);
    expect(split).toHaveLength(2);
    expect(split[0]?.markers).toHaveLength(0);
    const joined = segmentDraft(wrapped, { joinWrappedLines: true });
    expect(joined).toHaveLength(1);
    expect(joined[0]?.markers.map((marker) => marker.references[0]?.key)).toEqual(['EC-ITEMA-0002']);
  });

  it('parses inline PMID and DOI citations as item-level markers (#14)', () => {
    const draft = 'TRX1 protects mitochondria（PMID 36480290；doi:10.1089/ars.2021.0072）。Also https://doi.org/10.1000/xyz.';
    const markers = parseDraftMarkers(draft);
    expect(markers.map((marker) => marker.references[0])).toEqual([
      { kind: 'pmid', key: '36480290' },
      { kind: 'doi', key: '10.1089/ars.2021.0072' },
      { kind: 'doi', key: '10.1000/xyz' },
    ]);
    expect(parseDraftMarkers('Keep bracket form [@pmid:11111; @doi:10.1089/ars.2021.0072]')[0]?.references).toEqual([
      { kind: 'pmid', key: '11111' },
      { kind: 'doi', key: '10.1089/ars.2021.0072' },
    ]);
  });
});
