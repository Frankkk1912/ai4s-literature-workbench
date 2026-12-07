import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { crc32, inflateRawSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BbtClient } from '../../../src/api/bbt-client.js';
import { StyleResolver } from '../../../src/features/citation/styles.js';
import { buildReviewCorpus } from '../../../src/features/review/corpus.js';
import { addReviewEvidence } from '../../../src/features/review/evidence-store.js';
import { initReviewProject, reviewDirectory } from '../../../src/features/review/project.js';
import { exportReviewDraft, polishBibliographyEntry } from '../../../src/features/review/render.js';
import { verifyReviewDraft } from '../../../src/features/review/verify.js';
import { article, fixture, gold, itemsScope, pdf, reviewMock } from './helpers.js';

const gb = 'china-national-standard-gb-t-7714-2015-numeric';
const superscript = 'vancouver-superscript';
const metadata = (title: string, family: string, given: string, year: number, language: string) => ({
  id: 'translator-id', type: 'article-journal', title, author: [{ family, given }],
  issued: { 'date-parts': [[year]] }, 'container-title': 'Fixture Journal',
  volume: '4', issue: '2', page: '11–18', language,
});

let dataDir: string;
beforeEach(async () => { dataDir = await mkdtemp(join(tmpdir(), 'ai4s-review-export-')); });
afterEach(async () => { await rm(dataDir, { recursive: true, force: true }); });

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

const run = promisify(execFile);

async function wordFixture() {
  const mock = await project();
  const quote = 'The control group reported preliminary results.';
  mock.items.get('ZHITEM01').data.abstractNote = quote;
  await buildReviewCorpus(mock.directory, mock.ctx, { force: true });
  await addReviewEvidence(mock.directory, [{ item_key: 'ZHITEM01', quote, claim: quote, claim_type: 'finding' }]);
  const draft = await readFile(fixture('word-export-draft.md'), 'utf8');
  const result = await exportReviewDraft(mock.directory, draft, { format: 'docx', locale: 'zh-CN' }, mock.ctx);
  return { ...result, directory: mock.directory, ctx: mock.ctx, draft };
}

describe('review export', () => {
  it('writes a valid Word ZIP with parseable OOXML and required relationships', async ({ skip }) => {
    for (const python of ['python3', 'python']) {
      const probe = await run(python, ['-I', '-c', 'import sys; print(sys.version_info[0])'], { timeout: 3000 })
        .catch(() => undefined);
      if (probe?.stdout.trim() !== '3') continue;
      const { path } = await wordFixture();
      await run(python, ['-I', fileURLToPath(fixture('check-docx-package.py')), path], { timeout: 5000 });
      return;
    }
    skip();
  });

  it('cleans Word draft prose and keeps checkable sections and live Zotero fields', async () => {
    const result = await wordFixture();
    const parts = unzip(await readFile(result.path));
    const document = parts['word/document.xml']!;
    const paragraphs = Array.from(document.matchAll(/<w:p>(.*?)<\/w:p>/gu), ([, paragraph]) =>
      Array.from(paragraph!.matchAll(/<w:t xml:space="preserve">(.*?)<\/w:t>/gu), ([, value]) => unescapeXml(value!)).join(''));
    expect(paragraphs.slice(0, -2)).toEqual([
      '校准 & 对照',
      'Chamber calibration (1).',
      '对照组只报告了初步结果（仅有摘要 (2)）。',
      '证据缺口',
      '温度范围尚无全文证据。报告的读数为 x_i < y。 后续核查：t = 2。旧引文 [citation key: legacy2020] 和 [citation key: legacy2021; 见; 第 7 页] 待核查。',
      'L = x + y',
      'T = 3',
      '预算为 $5 到 $10，原始编码为 {A}。',
      '参考文献',
    ]);
    expect(paragraphs.slice(-2)).toEqual([expect.stringContaining('A & B < C'), expect.stringContaining('模拟对照研究')]);
    expect(document).toContain('<w:pStyle w:val="Heading2"/></w:pPr><w:r><w:t xml:space="preserve">证据缺口</w:t>');
    expect(document).toContain('ADDIN ZOTERO_BIBL');
    expect(citationFields(document).map((field) => field.citationItems)).toMatchObject([
      [{ uris: ['http://zotero.org/users/123/items/ENITEM01'], locator: '12', label: 'page' }],
      [{ uris: ['http://zotero.org/users/123/items/ZHITEM01'], itemData: { title: '模拟对照研究' } }],
    ]);
    expect(result.bibliography_audit).toMatchObject([
      { item_key: 'ENITEM01', citation_locators: '12' },
      { item_key: 'ZHITEM01', support_tier: 'abstract' },
    ]);
    const markdown = await exportReviewDraft(result.directory, result.draft, { format: 'markdown' }, result.ctx);
    expect(markdown.content).toContain('\\cite{legacy2020}');
  });

  it.each([
    [undefined, 'en-US', 'vancouver', /First \(1\)/u],
    [superscript, 'zh-CN', superscript, /First <sup>1<\/sup>/u],
    ['nlm-citation-sequence', 'en-US', 'nlm-citation-sequence', /First \(1\)/u],
    [`https://www.zotero.org/styles/${gb}`, 'en-US', gb, /First <sup>\[1\]<\/sup>/u],
    ['gbt7714', 'zh-CN', gb, /First <sup>\[1\]<\/sup>/u],
    ['APA 7', 'en-US', 'apa', /\(Garcia, 2021, p\. 12\)/u],
    ['apa', 'zh-CN', 'apa', /Garcia.+2021.+12/u],
  ] as const)('renders %s in %s offline with stable numbering and a bibliography', async (style, locale, styleId, citation) => {
    const mock = await project();
    const fetchImpl = vi.fn(async () => { throw new Error('Export must use embedded CSL assets'); });
    mock.ctx.styles = new StyleResolver({ fetchImpl });
    const draft = '# Review\n\nFirst [@item:ENITEM01, p. 12]. 第二项［@ZHITEM01］。 Again [@ENITEM01]. Both [@ENITEM01; @ZHITEM01].';
    const result = await exportReviewDraft(mock.directory, draft, { format: 'markdown', style, locale }, mock.ctx);
    expect(result).toMatchObject({ format: 'markdown', style: styleId, style_id: styleId, locale, citation_count: 4, reference_count: 2 });
    expect(result.content).toMatch(citation);
    expect(result.content).toContain(locale === 'zh-CN' ? '## 参考文献' : '## References');
    expect(result.content).toContain('模拟对照研究');
    expect(result.content).toContain('Fixture Journal');
    expect(result.content).not.toContain('[@');
    if (styleId === 'vancouver') expect(result.content).toContain('Again (1). Both (1,2).');
    if (styleId === superscript) expect(result.content).toContain('Again <sup>1</sup>. Both <sup>1,2</sup>.');
    if (styleId === gb) expect(result.content).toContain('Again <sup>[1]</sup>.');
    expect(result.path).toBe(join(mock.directory, 'exports', `draft.${result.style}.md`));
    expect(await readFile(result.path, 'utf8')).toBe(result.content);
    expect(mock.router.getItem.mock.calls).toEqual([
      ['ENITEM01', { library: mock.library, include: 'data,csljson' }],
      ['ZHITEM01', { library: mock.library, include: 'data,csljson' }],
    ]);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('reports bundled choices for an unknown style when offline', async () => {
    const mock = await project();
    const fetchImpl = vi.fn(async () => { throw new Error('fixture offline'); });
    mock.ctx.styles = new StyleResolver({ fetchImpl });
    await expect(exportReviewDraft(mock.directory, 'First [@ENITEM01].',
      { format: 'markdown', style: 'unknown-style' }, mock.ctx)).rejects.toThrow(
      /Could not fetch CSL style "unknown-style".*Bundled offline styles:.*vancouver.*vancouver-superscript.*apa.*china-national-standard-gb-t-7714-2015-numeric/u,
    );
    expect(mock.router.getItem).not.toHaveBeenCalled();
    expect(fetchImpl).toHaveBeenCalled();
  });

  it('caches a fetched dependent style for offline exports and keeps the chosen DOCX ID', async () => {
    const mock = await project();
    const cacheDir = join(dataDir, 'csl-styles');
    const style = 'nature-biotechnology';
    const xml = (body: string) => `<style xmlns="http://purl.org/net/xbiblio/csl" version="1.0" class="in-text">${body}</style>`;
    const parent = xml('<citation><layout prefix="[" suffix="]"><text variable="citation-number"/></layout></citation>');
    const fetchImpl = vi.fn(async (url: string) => {
      if (url === `https://www.zotero.org/styles/${style}`) {
        return new Response(xml('<info><link href="http://www.zotero.org/styles/nature" rel="independent-parent"/></info>'));
      }
      if (url === 'https://www.zotero.org/styles/nature') return new Response(parent);
      return new Response(null, { status: 404 });
    });
    mock.ctx.styles = new StyleResolver({ fetchImpl, cacheDir });
    const draft = 'First [@ENITEM01, p. 12].';
    const first = await exportReviewDraft(mock.directory, draft, { format: 'markdown', style }, mock.ctx);
    expect(first.content).toBe('First [1].\n');
    expect(fetchImpl).toHaveBeenCalledTimes(2);

    const offlineFetch = vi.fn(async () => { throw new Error('fixture offline'); });
    mock.ctx.styles = new StyleResolver({ fetchImpl: offlineFetch, cacheDir });
    const result = await exportReviewDraft(mock.directory, draft, { format: 'docx', style }, mock.ctx);
    const parts = unzip(await readFile(result.path));
    expect(result.style_id).toBe(style);
    expect(unescapeXml(parts['docProps/custom.xml']!)).toContain(`id="http://www.zotero.org/styles/${style}"`);
    expect(citationFields(parts['word/document.xml']!)[0].properties.plainCitation).toBe('[1]');
    expect(offlineFetch).not.toHaveBeenCalled();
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
    expect(document).not.toContain('<w:vertAlign');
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

  it.each([
    { style: undefined, styleId: 'vancouver', citations: ['(1)', '(1,2)'], superscriptRuns: false },
    { style: superscript, styleId: superscript, citations: ['1', '1,2'], superscriptRuns: true },
  ])('writes $styleId Word runs and Zotero fields with hidden page locators', async ({ style, styleId, citations, superscriptRuns }) => {
    const mock = await project('user', true);
    const first = {
      ...metadata('A & B < C', 'Garcia', 'Julia', 2021, 'en-US'),
      DOI: '10.1234/example', URL: 'https://example.org/article',
    };
    const second = { ...metadata('模拟对照研究', '王', '芳', 2022, 'zh-CN'), PMID: '23456789' };
    mock.items.get('ENITEM01').csljson = [first];
    mock.items.get('ENITEM01').data.extra = 'PMID: 12345678';
    mock.items.get('ZHITEM01').csljson = [second];
    const draft = 'First [@ENITEM01, p. 12]. Both [@ENITEM01, pp. 12–14; @ZHITEM01].';
    const result = await exportReviewDraft(mock.directory, draft, { format: 'docx', style }, mock.ctx);
    const parts = unzip(await readFile(result.path));
    const document = parts['word/document.xml']!;
    const prefs = [...parts['docProps/custom.xml']!.matchAll(/name="ZOTERO_PREF_(\d+)"><vt:lpwstr>(.+?)<\/vt:lpwstr>/gu)];
    expect(prefs.map((match) => match[1])).toEqual(['1', '2']);
    const chunks = prefs.map((match) => unescapeXml(match[2]!));
    expect(chunks[0]).toHaveLength(255);
    expect(chunks.join('')).toMatch(
      /^<data data-version="3" zotero-version="7\.0"><session id="[0-9a-f-]+"\/><style id="http:\/\/www\.zotero\.org\/styles\/[a-z-]+" locale="en-US" hasBibliography="1" bibliographyStyleHasBeenSet="0"\/><prefs><pref name="fieldType" value="Field"\/><\/prefs><\/data>$/u,
    );
    expect(chunks.join('')).toContain(`id="http://www.zotero.org/styles/${styleId}"`);
    expect(unescapeXml(document)).toContain('ADDIN ZOTERO_BIBL {"uncited":[],"omitted":[],"custom":[]} CSL_BIBLIOGRAPHY');

    const cites = citationFields(document);
    const english = {
      id: 1, uris: ['http://zotero.org/users/0/items/ENITEM01'], itemData: { ...first, id: 1, PMID: '12345678' },
    };
    expect(cites.map((cite) => cite.citationItems)).toEqual([
      [{ ...english, locator: '12', label: 'page' }],
      [{ ...english, locator: '12–14', label: 'page' }, {
        id: 2, uris: ['http://zotero.org/users/0/items/ZHITEM01'], itemData: { ...second, id: 2 },
      }],
    ]);
    expect(cites.map((cite) => cite.properties.plainCitation)).toEqual(citations);
    for (const cite of cites) expect(cite.properties.formattedCitation.includes('\\super')).toBe(superscriptRuns);

    const fallbacks = [...document.matchAll(/ADDIN ZOTERO_ITEM CSL_CITATION [^<]+<\/w:instrText><\/w:r><w:r><w:fldChar w:fldCharType="separate"\/><\/w:r>(.*?)<w:r><w:fldChar w:fldCharType="end"\/><\/w:r>/gu)];
    const runProperties = superscriptRuns ? '<w:rPr><w:vertAlign w:val="superscript"/></w:rPr>' : '';
    expect(fallbacks.map((match) => match[1])).toEqual(citations.map((citation) =>
      `<w:r>${runProperties}<w:t xml:space="preserve">${citation}</w:t></w:r>`));
  });

  it('fails before reading Zotero metadata or writing when a citation cannot resolve', async () => {
    const mock = await project();
    await expect(exportReviewDraft(mock.directory, '[@EC-ENITEM01-9999]', { format: 'markdown' }, mock.ctx))
      .rejects.toThrow('unknown_card');
    expect(mock.router.getItem).not.toHaveBeenCalled();
    await expect(readFile(join(mock.directory, 'exports', 'draft.vancouver.md'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('uses BBT citekeys by item identity and writes matching CSL-JSON and a citeproc command', async () => {
    const mock = await project();
    const bbt = new BbtClient({ fetchImpl: vi.fn(async (_url, init) => {
      expect(JSON.parse(String(init?.body))).toMatchObject({
        method: 'item.citationkey', params: [['ENITEM01', 'ZHITEM01']],
      });
      return Response.json({ result: { ZHITEM01: 'wang2022', ENITEM01: 'garcia2021' } });
    }) });
    const draft = 'Prior results [@ENITEM01, p. 12; @ZHITEM01].\n\nAgain [@ENITEM01].';
    const result = await exportReviewDraft(mock.directory, draft, { format: 'pandoc', style: 'apa' }, { ...mock.ctx, bbt });
    expect(result).toMatchObject({
      citekeys: { ENITEM01: 'garcia2021', ZHITEM01: 'wang2022' },
      bibliography_audit: [{ item_key: 'ENITEM01', cite_count: 2 }, { item_key: 'ZHITEM01', cite_count: 1 }],
    });
    expect(result.content).toContain('Prior results [@garcia2021, p. 12; @wang2022].\n\nAgain [@garcia2021].');
    expect(result.content).toContain('pandoc --citeproc --bibliography=draft.apa.pandoc.csl.json');
    expect(JSON.parse(await readFile(result.bibliography_path!, 'utf8'))).toMatchObject([
      { id: 'garcia2021', type: 'article-journal' }, { id: 'wang2022', title: '模拟对照研究' },
    ]);
    expect(await readFile(result.csl_path!, 'utf8')).toContain('http://www.zotero.org/styles/apa');
  });

  it('falls back per item on missing or duplicate BBT keys and when BBT is unreachable', async () => {
    const mock = await project();
    const draft = 'Prior results [@ZHITEM01; @ENITEM01].';
    const exportWith = (fetchImpl: typeof fetch) => exportReviewDraft(mock.directory, draft, { format: 'pandoc' },
      { ...mock.ctx, bbt: new BbtClient({ fetchImpl }) });
    const missingFirst = await exportWith(async () => Response.json({ result: { ENITEM01: 'garcia2021' } }));
    expect(missingFirst.content).toContain('[@zotero-user-123-ZHITEM01; @garcia2021]');
    const duplicate = await exportWith(async () => Response.json({ result: { ENITEM01: 'same', ZHITEM01: 'same' } }));
    const offline = await exportWith(async () => { throw new Error('fixture offline'); });
    expect(duplicate.content).toBe(offline.content);
    expect(offline.content).toContain('[@zotero-user-123-ZHITEM01; @zotero-user-123-ENITEM01]');
  });

  it('resolves a public group to its desktop BBT library ID', async () => {
    const mock = await project('group');
    mock.items.get('ENITEM01').library = { id: 456, name: 'Fixture group' };
    const bbt = new BbtClient({ fetchImpl: vi.fn(async (_url, init) => {
      const { method, params } = JSON.parse(String(init?.body));
      if (method === 'user.groups') return Response.json({ result: [{ id: 7, name: 'Fixture group' }] });
      expect(params).toEqual([['7:ENITEM01']]);
      return Response.json({ result: { '7:ENITEM01': 'group2021' } });
    }) });
    const result = await exportReviewDraft(mock.directory, 'Prior results [@ENITEM01].', { format: 'pandoc' }, { ...mock.ctx, bbt });
    expect(result.content).toContain('[@group2021]');
  });

  it.each(['user', 'group'] as const)('writes Scannable Cite text for a %s library', async (type) => {
    const mock = await project(type);
    const result = await exportReviewDraft(mock.directory, 'Both [@ENITEM01, p. 12; @ZHITEM01].', { format: 'odf_scan' }, mock.ctx);
    const prefix = `${type === 'user' ? 'zu' : 'zg'}:${mock.library.id}`;
    expect(result.path).toMatch(/\.odf-scan\.md$/u);
    expect(result.content).toBe(`Both { | Garcia, 2021 | p. 12 | | ${prefix}:ENITEM01 } { | 王, 2022 |  | | ${prefix}:ZHITEM01 }.\n`);
  });

  it('writes real Unicode RTF with the built-in RTF Scan syntax and locators', async () => {
    const mock = await project();
    const result = await exportReviewDraft(mock.directory, '证据 {text} [@ENITEM01, pp. 12–14; @ZHITEM01].', { format: 'rtf_scan' }, mock.ctx);
    expect(result.path).toMatch(/\.rtf$/u);
    expect(result.content).toMatchInlineSnapshot(`
      "{\\rtf1\\ansi\\uc1
      \\u-29759?\\u25454? \\{text\\} \\{Garcia, "A & B < C", 2021, 12-14; \\u29579?, "\\u27169?\\u25311?\\u23545?\\u29031?\\u30740?\\u31350?", 2022\\}.\\par

      }
      "
    `);
  });

  it('strips markdown headings and emphasis from rtf_scan without breaking cite markers (#28)', async () => {
    const mock = await project();
    const draft = '## 1. 标题\n\n结论是 **粗体** 结果 [@ENITEM01].';
    const result = await exportReviewDraft(mock.directory, draft, { format: 'rtf_scan' }, mock.ctx);
    expect(result.content).not.toContain('##');
    expect(result.content).not.toContain('**');
    // encodeScanRtf escapes braces; the scannable cite payload remains intact.
    expect(result.content).toContain('\\{Garcia, "A & B < C", 2021\\}');
    expect(result.content).toMatch(/\\u-?\d+\?/u); // CJK still RTF-escaped
  });

  it('writes an audit table with identifiers, support and applied semantic verdicts', async () => {
    const mock = await project();
    const key = 'ENITEM01';
    const quote = 'The calibration produced a plateau in the test chamber.';
    Object.assign(mock.items.get(key).data, { DOI: '10.1234/example', extra: 'PMID: 12345678', abstractNote: quote });
    await buildReviewCorpus(mock.directory, mock.ctx, { force: true });
    await addReviewEvidence(mock.directory, [{ item_key: key, quote, claim: 'A plateau occurred.', claim_type: 'finding' }]);
    const draft = 'A plateau occurred [@EC-ENITEM01-0001].';
    const [{ id, sentence_sha256, quotes_sha256 }] = (await verifyReviewDraft(mock.directory, draft)).semantic_skeleton;
    await verifyReviewDraft(mock.directory, draft, false, [
      { id, sentence_sha256, quotes_sha256, verdict: 'unsupported', rationale: 'The draft overstates the finding.' },
    ]);
    const result = await exportReviewDraft(mock.directory, draft, { format: 'markdown' }, mock.ctx);
    expect(await readFile(result.audit_path, 'utf8')).toContain('| ENITEM01 | 10.1234/example | 12345678 | 1 | abstract | unsupported |');
  });

  it('polishes zh-CN bibliography spacing and suppresses Internet/载于 terms (#27)', () => {
    expect(polishBibliographyEntry('1.Smith J. Title [网际网络]. 2023年; 载于: https://example.com', 'zh-CN'))
      .toBe('1. Smith J. Title. 2023年; https://example.com');
    expect(polishBibliographyEntry('12.Garcia. Title.', 'en-US')).toBe('12. Garcia. Title.');
  });

  it('renders volume/issue/pages in Vancouver markdown bibliography (#27)', async () => {
    const mock = await project();
    const result = await exportReviewDraft(mock.directory, 'First [@item:ENITEM01].', {
      format: 'markdown', style: 'vancouver', locale: 'en-US',
    }, mock.ctx);
    expect(result.content).toMatch(/4\(2\):\s*11/u);
    expect(result.content).toMatch(/^1\. /mu);
  });

  it('auto-fills citation locators from exact card page_label when the marker omits them (#26)', async () => {
    const mock = await project();
    const key = 'ENITEM01';
    const quote = gold['en-single-column.pdf'].quotes[0]!.quote;
    const page_label = gold['en-single-column.pdf'].quotes[0]!.page_label;
    mock.children.set(key, [pdf('ENFILE01')]);
    mock.pdfFiles.set('ENFILE01', await readFile(fixture('en-single-column.pdf')));
    await buildReviewCorpus(mock.directory, mock.ctx, { force: true });
    const added = await addReviewEvidence(mock.directory, [{
      item_key: key, quote, claim: 'A plateau occurred.', claim_type: 'finding',
    }]);
    expect(added.results[0]).toMatchObject({ status: 'accepted', page_source: 'exact', page_label });
    const draft = `A plateau occurred [@EC-${key}-0001].`;
    const result = await exportReviewDraft(mock.directory, draft, { format: 'markdown', style: 'apa' }, mock.ctx);
    expect(result.bibliography_audit).toMatchObject([{
      item_key: key, citation_locators: page_label, evidence_page_labels: page_label,
    }]);
    expect(result.content).toMatch(new RegExp(`p\\.\\s*${page_label}`, 'u'));
  });
});
