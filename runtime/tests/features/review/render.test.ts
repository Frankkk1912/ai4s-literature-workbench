import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { crc32, inflateRawSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildReviewCorpus } from '../../../src/features/review/corpus.js';
import { initReviewProject, reviewDirectory } from '../../../src/features/review/project.js';
import { exportReviewDraft } from '../../../src/features/review/render.js';
import { article, itemsScope, reviewMock } from './helpers.js';

const gb = 'china-national-standard-gb-t-7714-2015-numeric';
const metadata = (title: string, family: string, given: string, year: number, language: string) => ({
  id: 'translator-id', type: 'article-journal', title, author: [{ family, given }],
  issued: { 'date-parts': [[year]] }, 'container-title': 'Fixture Journal',
  volume: '4', issue: '2', page: '11–18', language,
});

let dataDir: string;
beforeEach(async () => { dataDir = await mkdtemp(join(tmpdir(), 'ai4s-review-export-')); });
afterEach(async () => { await rm(dataDir, { recursive: true, force: true }); vi.unstubAllGlobals(); });

async function project(type: 'user' | 'group' = 'user', local = false) {
  const mock = reviewMock(dataDir, { local });
  const slug = 'test-review';
  const library = type === 'user' ? mock.library : { type, id: 456 };
  const scope = itemsScope(['ENITEM01', 'ZHITEM01']);
  const first = metadata('A & B < C', 'Garcia', 'Julia', 2021, 'en-US');
  const second = metadata('模拟对照研究', '王', '芳', 2022, 'zh-CN');
  mock.items.set('ENITEM01', { ...article('ENITEM01'), csljson: JSON.stringify([first]) });
  mock.items.set('ZHITEM01', { ...article('ZHITEM01'), csljson: { items: [second] } });
  await initReviewProject(dataDir, { slug, library, language: 'en', question: 'Fixture question', scope });
  const directory = reviewDirectory(dataDir, library, slug);
  await buildReviewCorpus(directory, mock.ctx);
  mock.router.getItem.mockClear();
  return { ...mock, directory, library };
}

/** Read the central directory and inflate parts the way an independent ZIP reader does. */
function unzip(zip: Buffer) {
  const end = zip.length - 22;
  expect(zip.readUInt32LE(end)).toBe(0x06054b50);
  let cursor = zip.readUInt32LE(end + 16);
  const entries: Record<string, string> = {};
  for (let index = 0; index < zip.readUInt16LE(end + 10); index++) {
    expect(zip.readUInt32LE(cursor)).toBe(0x02014b50);
    expect(zip.readUInt16LE(cursor + 10)).toBe(8);
    const length = zip.readUInt16LE(cursor + 28);
    const name = zip.subarray(cursor + 46, cursor + 46 + length).toString();
    const local = zip.readUInt32LE(cursor + 42);
    expect(zip.readUInt32LE(local)).toBe(0x04034b50);
    const start = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
    const data = inflateRawSync(zip.subarray(start, start + zip.readUInt32LE(cursor + 20)));
    expect(crc32(data)).toBe(zip.readUInt32LE(cursor + 16));
    expect(data.length).toBe(zip.readUInt32LE(cursor + 24));
    entries[name] = data.toString();
    cursor += 46 + length + zip.readUInt16LE(cursor + 30) + zip.readUInt16LE(cursor + 32);
  }
  expect(cursor).toBe(end);
  return entries;
}

function unescapeXml(text: string) {
  return text.replaceAll('&apos;', "'").replaceAll('&quot;', '"')
    .replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&amp;', '&');
}

function citationFields(xml: string) {
  return Array.from(xml.matchAll(/<w:instrText xml:space="preserve"> ADDIN ZOTERO_ITEM CSL_CITATION (.+?) <\/w:instrText>/gu),
    (match) => JSON.parse(unescapeXml(match[1]!)));
}

describe('review export', () => {
  it.each([
    ['vancouver', 'en-US', /\(1:12\)/u],
    ['vancouver', 'zh-CN', /\(1:12\)/u],
    [gb, 'en-US', /<sup>\[1:12\]<\/sup>/u],
    [gb, 'zh-CN', /<sup>\[1:12\]<\/sup>/u],
    ['APA 7', 'en-US', /\(Garcia, 2021, p\. 12\)/u],
    ['apa', 'zh-CN', /Garcia.+2021.+12/u],
  ] as const)('renders %s in %s offline with stable numbering and a bibliography', async (style, locale, citation) => {
    const mock = await project();
    const fetch = vi.fn(() => { throw new Error('Export must use embedded CSL assets'); });
    vi.stubGlobal('fetch', fetch);
    const draft = '# Review\n\nFirst [@item:ENITEM01, p. 12]. 第二项［@ZHITEM01］。 Again [@ENITEM01].';
    const result = await exportReviewDraft(mock.directory, draft, { format: 'markdown', style, locale }, mock.ctx);
    expect(result).toMatchObject({ format: 'markdown', locale, citation_count: 3, reference_count: 2 });
    expect(result.content).toMatch(citation);
    expect(result.content).toContain(locale === 'zh-CN' ? '## 参考文献' : '## References');
    expect(result.content).toContain('模拟对照研究');
    expect(result.content).toContain('Fixture Journal');
    expect(result.content).not.toContain('[@');
    if (style === 'vancouver') expect(result.content).toContain('Again (1).');
    if (style === gb) expect(result.content).toContain('Again <sup>[1]</sup>.');
    expect(result.path).toBe(join(mock.directory, 'exports', `draft.${result.style}.md`));
    expect(await readFile(result.path, 'utf8')).toBe(result.content);
    expect(mock.router.getItem.mock.calls).toEqual([
      ['ENITEM01', { library: mock.library, include: 'data,csljson' }],
      ['ZHITEM01', { library: mock.library, include: 'data,csljson' }],
    ]);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('updates earlier APA citations when later ones need disambiguation', async () => {
    const mock = await project();
    mock.items.get('ZHITEM01').csljson = [metadata('Later title', 'Garcia', 'Julia', 2021, 'en-US')];
    const result = await exportReviewDraft(mock.directory, 'One [@ENITEM01]. Two [@ZHITEM01].',
      { format: 'markdown', style: 'apa' }, mock.ctx);
    expect(result.content).toMatch(/One \(Garcia, 2021a\)\. Two \(Garcia, 2021b\)/u);
  });

  it.each(['user', 'group'] as const)('writes live Word fields and fallback runs for a %s library', async (type) => {
    const mock = await project(type);
    const draft = '# A & B\n\n**A [@item:ENITEM01, p. 12]** and *B* [@ZHITEM01; @ENITEM01].';
    const result = await exportReviewDraft(mock.directory, draft, { format: 'docx', style: 'apa' }, mock.ctx);
    const parts = unzip(await readFile(result.path));
    expect(parts['[Content_Types].xml']).toContain('wordprocessingml.document.main+xml');
    expect(parts['_rels/.rels']).toContain('docProps/custom.xml');
    expect(parts['word/_rels/document.xml.rels']).toContain('styles.xml');
    const document = parts['word/document.xml']!;
    const prefs = parts['docProps/custom.xml']!;
    const data = [...prefs.matchAll(/name="ZOTERO_PREF_\d+"><vt:lpwstr>(.+?)<\/vt:lpwstr>/gu)]
      .map((match) => unescapeXml(match[1]!)).join('');
    expect(data).toContain('data-version="3"');
    expect(data).toContain('id="http://www.zotero.org/styles/apa" locale="en-US"');
    expect(data).toContain('name="fieldType" value="Field"');
    expect(prefs).toContain('ZOTERO_PREF_2');
    expect(document).toMatch(/w:val="Heading1".*?>A &amp; B<.*?<w:b\/>.*?>A <.*?<w:i\/>.*?>B</u);
    expect(document).toContain('ADDIN ZOTERO_BIBL {&quot;uncited&quot;:[],&quot;omitted&quot;:[],&quot;custom&quot;:[]} CSL_BIBLIOGRAPHY');
    expect(document).toContain('Fixture Journal');
    expect(document).toContain('A &amp; B &lt; C');
    expect(document).toContain('(Garcia, 2021, p. 12)');
    for (const token of ['begin', 'separate', 'end']) {
      expect(document.match(new RegExp(`w:fldCharType="${token}"`, 'gu'))).toHaveLength(3);
    }

    const cites = citationFields(document);
    expect(cites).toHaveLength(2);
    expect(cites[0].citationID).not.toBe(cites[1].citationID);
    const prefix = `http://zotero.org/${type}s/${mock.library.id}/items/`;
    expect(cites[0].citationItems[0]).toMatchObject({
      id: 1, uris: [prefix + 'ENITEM01'], itemData: { id: 1, title: 'A & B < C', type: 'article-journal' },
      locator: '12', label: 'page',
    });
    expect(cites[1].citationItems.map((item: { id: number }) => item.id)).toEqual([2, 1]);
    for (const cite of cites) {
      expect(cite).toMatchObject({
        citationID: expect.any(String), properties: {
          formattedCitation: expect.any(String), plainCitation: expect.any(String), noteIndex: 0,
        }, schema: 'https://github.com/citation-style-language/schema/raw/master/csl-citation.json',
      });
    }
  });

  it('uses the desktop personal-library alias for unsynced items, and keeps numeric locators in the live field', async () => {
    const mock = await project('user', true);
    const result = await exportReviewDraft(mock.directory, 'First [@ENITEM01, p. 12].', { format: 'docx' }, mock.ctx);
    const document = unzip(await readFile(result.path))['word/document.xml']!;
    expect(citationFields(document)[0].citationItems[0]).toMatchObject({
      uris: ['http://zotero.org/users/0/items/ENITEM01'], locator: '12', suffix: ':12',
    });
    expect(document).toContain('(1:12)');
  });

  it('fails before reading Zotero metadata or writing when a citation cannot resolve', async () => {
    const mock = await project();
    await expect(exportReviewDraft(mock.directory, '[@EC-ENITEM01-9999]', { format: 'markdown' }, mock.ctx))
      .rejects.toThrow('unknown_card');
    expect(mock.router.getItem).not.toHaveBeenCalled();
    await expect(readFile(join(mock.directory, 'exports', 'draft.vancouver.md'))).rejects.toMatchObject({ code: 'ENOENT' });
  });
});
