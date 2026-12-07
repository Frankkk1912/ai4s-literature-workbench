import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildReviewCorpus, listAttachmentAnnotations, loadReviewCorpus } from '../../../src/features/review/corpus.js';
import { searchReviewPassages } from '../../../src/features/review/passages.js';
import { article, fixture, itemsScope, pdf, reviewMock } from './helpers.js';

let dataDir: string;
beforeEach(async () => { dataDir = await mkdtemp(join(tmpdir(), 'ai4s-review-corpus-')); });
afterEach(async () => { await rm(dataDir, { recursive: true, force: true }); });

describe('review corpus', () => {
  it('paginates both collections and items, expands descendants, and de-duplicates the scope', async () => {
    const root = 'ROOT0001';
    const sub = 'SUBC0001';
    const deep = 'DEEP0001';
    const collections = Array.from({ length: 100 }, (_, i) => ({ key: `UNUSED${i}`, data: {} }));
    collections.push({ key: sub, data: { parentCollection: root } } as any, { key: deep, data: { parentCollection: sub } } as any);
    const mock = reviewMock(dataDir, { collections });
    const explicit = article('EXPLICIT');
    mock.items.set(explicit.key, explicit);
    const mainItems = Array.from({ length: 101 }, (_, i) => article(`MAIN${i}`));
    mock.inCollection.set(root, [...mainItems, article('NOTE0001', { itemType: 'note' }), pdf('FILE0000')]);
    mock.inCollection.set(sub, [mainItems[0], article('ANNOT001', { itemType: 'annotation' })]);
    mock.inCollection.set(deep, [article('DEEPPPR1')]);
    const directory = await mock.init({ collection_key: root, include_subcollections: true, item_keys: ['MAIN0', explicit.key] });

    const result = await buildReviewCorpus(directory, mock.ctx);
    expect(result).toMatchObject({ total: 103, processed: 103, by_status: { no_text: 103 }, failure_count: 103 });
    expect(result.failures).toHaveLength(50);
    expect(mock.router.listCollections.mock.calls.map(([q]) => q.start)).toEqual([0, 100]);
    expect(mock.router.searchItems.mock.calls.map(([q]) => [q.collectionKey, q.start])).toEqual([
      [root, 0], [root, 100], [sub, 0], [deep, 0],
    ]);
    expect(mock.router.getItem.mock.calls.map(([key]) => key)).toEqual([explicit.key]);
    expect(mock.router.getItemChildren.mock.calls.map(([key]) => key)).not.toContain('NOTE0001');
    await expect(buildReviewCorpus(directory, mock.ctx, { max_items: 100 })).rejects.toThrow('max_items');
    expect((await loadReviewCorpus(directory)).entries).toHaveLength(103);
  });

  it('classifies PDF, cloud, abstract and missing text and reads selected PDF annotations', async () => {
    const mock = reviewMock(dataDir);
    for (const item of [
      article('EXACT001'), article('CHINESE1'), article('CLOUD001'), article('SCANNED1'),
      article('ABSTRACT', { abstractNote: 'An abstract with recoverable evidence.', DOI: 'https://doi.org/10.1000/demo.' }),
      article('MISSING1'), article('URL00001', { DOI: '10.1000/link' }),
    ]) mock.items.set(item.key, item);
    const directory = await mock.init(itemsScope([...mock.items.keys()]));
    mock.children.set('EXACT001', [
      pdf('SUPP0001', {}, 100), pdf('EXACTPDF', {}, 500), pdf('NONPDF00', { contentType: 'text/html' }),
    ]);
    mock.children.set('CHINESE1', [pdf('ZHFILE01')]);
    mock.children.set('CLOUD001', [pdf('CLDFILE1')]);
    mock.children.set('SCANNED1', [pdf('SCANFILE')]);
    mock.children.set('URL00001', [pdf('LINKURL1', { linkMode: 'linked_url' })]);
    mock.children.set('EXACTPDF', [article('HILITE01', {
      itemType: 'annotation', parentItem: 'EXACTPDF', annotationType: 'highlight',
      annotationText: 'Test highlight', annotationComment: 'Test comment',
      annotationPageLabel: '1187', annotationPosition: '{"pageIndex":0}',
    }), article('UNOWNED1', { itemType: 'annotation', parentItem: 'OTHERPDF' })]);
    mock.cloudText.set('EXACTPDF', { content: 'Fallback cloud text should lose to the PDF.' });
    mock.cloudText.set('CLDFILE1', { content: 'A cloud-only example with approximate page information.', totalPages: 6, indexedPages: 3 });
    for (const [key, file] of [['EXACTPDF', 'en-single-column.pdf'], ['ZHFILE01', 'zh-cid.pdf'], ['SCANFILE', 'scanned-image-only.pdf']]) {
      mock.pdfFiles.set(key!, await readFile(fixture(file!)));
    }

    const stats = await buildReviewCorpus(directory, mock.ctx);
    expect(stats).toMatchObject({
      total: 7, processed: 7, multiple_pdfs: 1,
      by_status: { full_text: 3, abstract_only: 1, no_text: 3 },
      by_source: { pdf_bytes: 3, zotero_cloud_fulltext: 1, local_ft_cache: 0, none: 3 },
      suggestions: [{ item_key: 'ABSTRACT', doi: '10.1000/demo' }, { item_key: 'URL00001', doi: '10.1000/link' }],
      suggestion_action: expect.stringContaining('fulltext_fetch_submit'),
    });
    expect(JSON.stringify(stats)).not.toContain('recoverable evidence');
    const entries = new Map((await loadReviewCorpus(directory)).entries.map((entry) => [entry.item_key, entry]));
    expect(entries.get('EXACT001')).toMatchObject({
      attachment_key: 'EXACTPDF', page_mapping: 'exact', page_labels: ['1187', '1188', '1189'],
      notes: ['multiple_pdfs:2'], other_attachment_keys: ['SUPP0001'], annotations_count: 1,
    });
    expect(entries.get('SCANNED1')).toMatchObject({ text_status: 'no_text', notes: ['pdf_has_no_text_layer'] });
    expect(entries.get('CLOUD001')).toMatchObject({ pages: 6, indexed_pages: 3, page_mapping: 'approximate', page_labels: [] });
    expect(await listAttachmentAnnotations(mock.ctx.router, mock.library, 'EXACTPDF')).toEqual([{
      item_key: 'HILITE01', annotation_type: 'highlight', text: 'Test highlight', comment: 'Test comment',
      page_label: '1187', position: '{"pageIndex":0}',
    }]);
    expect(mock.router.getItemChildren).toHaveBeenCalledWith('EXACTPDF', expect.objectContaining({ itemType: 'annotation' }));
    expect(mock.web.downloadFileBytes.mock.calls.map(([, key]) => key)).not.toContain('LINKURL1');

    const en = await searchReviewPassages(directory, 'dry glass coupon', 3, ['EXACT001']);
    expect(en.passages[0]).toMatchObject({ item_key: 'EXACT001', page: 3, page_label: '1189', paragraph: 2, score: expect.any(Number) });
    const zh = await searchReviewPassages(directory, '心力衰竭');
    expect(zh.passages[0]).toMatchObject({
      item_key: 'CHINESE1', page: 1, page_label: '35', paragraph: 1, snippet: expect.stringContaining('心力衰竭'),
    });
    const cloud = await searchReviewPassages(directory, 'approximate', 3, ['CLOUD001']);
    expect(cloud.passages[0]).toMatchObject({ page_source: 'approximate', page: 1, page_label: null, char_start: 0 });
  });

  it('reuses unchanged entries and repairs missing or mismatched cache files', async () => {
    const mock = reviewMock(dataDir);
    const first = article('ITEM0001');
    const second = article('ITEM0002');
    mock.inCollection.set('ROOT0001', [first, second]);
    mock.children.set(first.key, [pdf('FIRSTPDF')]);
    mock.pdfFiles.set('FIRSTPDF', await readFile(fixture('en-single-column.pdf')));
    const directory = await mock.init({ collection_key: 'ROOT0001', include_subcollections: false, item_keys: [] });
    await buildReviewCorpus(directory, mock.ctx);
    mock.router.getItemChildren.mockClear();
    expect(await buildReviewCorpus(directory, mock.ctx)).toMatchObject({ processed: 0, skipped_unchanged: 2 });
    expect(mock.router.getItemChildren).not.toHaveBeenCalled();
    mock.inCollection.set('ROOT0001', [first, article(second.key, {}, 2)]);
    expect(await buildReviewCorpus(directory, mock.ctx)).toMatchObject({ processed: 1, skipped_unchanged: 1 });
    expect(mock.router.getItemChildren.mock.calls.map(([key]) => key)).toEqual([second.key]);
    const entry = (await loadReviewCorpus(directory)).entries[0]!;
    const cacheFile = join(directory, 'pages', `FIRSTPDF.${entry.content_sha256}.json`);
    const cached = JSON.parse(await readFile(cacheFile, 'utf8'));
    await writeFile(cacheFile, JSON.stringify({ ...cached, content_sha256: '0'.repeat(64) }));
    expect(await buildReviewCorpus(directory, mock.ctx)).toMatchObject({ processed: 1, skipped_unchanged: 1 });
    expect(JSON.parse(await readFile(cacheFile, 'utf8')).content_sha256).toBe(entry.content_sha256);
    await rm(cacheFile);
    expect(await buildReviewCorpus(directory, mock.ctx)).toMatchObject({ processed: 1, skipped_unchanged: 1 });
    mock.inCollection.set('ROOT0001', [first, article('ITEM0003')]);
    expect(await buildReviewCorpus(directory, mock.ctx, { force: true })).toMatchObject({ processed: 2, skipped_unchanged: 0, removed: 1 });
    expect((await loadReviewCorpus(directory)).entries.map(({ item_key }) => item_key)).toEqual([first.key, 'ITEM0003']);
  });

  it('uses managed, absolute and base-relative PDF paths and the desktop fulltext cache', async () => {
    const mock = reviewMock(dataDir, { local: true });
    const zoteroData = join(dataDir, 'zotero');
    const linkedBase = join(dataDir, 'linked');
    const stored = join(zoteroData, 'storage', 'STORED01');
    const ftCache = join(zoteroData, 'storage', 'FTCACHE1');
    for (const path of [stored, ftCache, linkedBase]) await mkdir(path, { recursive: true });
    const en = await readFile(fixture('en-single-column.pdf'));
    const zh = await readFile(fixture('zh-cid.pdf'));
    await writeFile(join(stored, 'paper.pdf'), en);
    await writeFile(join(dataDir, 'absolute.pdf'), zh);
    await writeFile(join(linkedBase, 'relative.pdf'), en);
    await writeFile(join(ftCache, '.zotero-ft-cache'), 'A desktop indexed fulltext passage with no pagination.');
    const attachments = [
      pdf('STORED01', { filename: 'paper.pdf' }),
      pdf('ABSOLUTE', { linkMode: 'linked_file', path: join(dataDir, 'absolute.pdf') }),
      pdf('RELATIVE', { linkMode: 'linked_file', path: 'attachments:relative.pdf' }),
      pdf('FTCACHE1'),
      pdf('BADPATH1', { linkMode: 'linked_file', path: 'attachments:../absolute.pdf' }),
      pdf('BADPATH2', { filename: '../../absolute.pdf' }),
    ];
    for (const [i, attachment] of attachments.entries()) {
      const item = article(`PAPER00${i}`);
      mock.items.set(item.key, item);
      mock.children.set(item.key, [attachment]);
    }
    const directory = await mock.init(itemsScope([...mock.items.keys()]));
    const stats = await buildReviewCorpus(directory, mock.ctx, { zotero_data_dir: zoteroData, linked_attachment_base_dir: linkedBase });
    expect(stats).toMatchObject({
      by_status: { full_text: 4, abstract_only: 0, no_text: 2 },
      by_source: { pdf_bytes: 3, local_ft_cache: 1 },
      failures: [
        { item_key: 'PAPER004', reasons: expect.arrayContaining(['unsafe_local_path']) },
        { item_key: 'PAPER005', reasons: expect.arrayContaining(['unsafe_local_path']) },
      ],
    });
    expect(mock.web.getFullText).not.toHaveBeenCalled();
    const entries = (await loadReviewCorpus(directory)).entries;
    expect(entries[1]).toMatchObject({ page_mapping: 'exact', page_labels: ['35', '36', '37'] });
    expect(entries[3]).toMatchObject({ page_mapping: 'approximate', pages: 0 });
    expect(await readFile(join(stored, 'paper.pdf'))).toEqual(en);
  });

  it.skipIf(process.platform === 'win32')('rejects managed PDF and linked-base symlink escapes', async () => {
    const mock = reviewMock(dataDir, { local: true });
    const zoteroData = join(dataDir, 'zotero');
    const linkedBase = join(dataDir, 'linked');
    const stored = join(zoteroData, 'storage', 'STORED01');
    const outside = join(dataDir, 'absolute.pdf');
    for (const path of [stored, linkedBase]) await mkdir(path, { recursive: true });
    await writeFile(outside, await readFile(fixture('en-single-column.pdf')));
    await symlink(outside, join(stored, 'paper.pdf'));
    await symlink(outside, join(linkedBase, 'paper.pdf'));
    mock.items.set('MANAGED1', article('MANAGED1'));
    mock.items.set('LINKED01', article('LINKED01'));
    mock.children.set('MANAGED1', [pdf('STORED01')]);
    mock.children.set('LINKED01', [pdf('LINKFILE', { linkMode: 'linked_file', path: 'attachments:paper.pdf' })]);
    const directory = await mock.init(itemsScope([...mock.items.keys()]));
    const result = await buildReviewCorpus(directory, mock.ctx, { zotero_data_dir: zoteroData, linked_attachment_base_dir: linkedBase });
    expect(result.failures).toEqual([
      { item_key: 'LINKED01', reasons: expect.arrayContaining(['linked_file_outside_base_dir', 'pdf_text_unavailable']) },
      { item_key: 'MANAGED1', reasons: expect.arrayContaining(['linked_file_outside_base_dir', 'pdf_text_unavailable']) },
    ]);
  });

  it.skipIf(process.platform === 'win32')('reports foreign Windows absolute linked_file paths (#36)', async () => {
    const mock = reviewMock(dataDir, { local: true });
    const zoteroData = join(dataDir, 'zotero');
    await mkdir(zoteroData, { recursive: true });
    mock.items.set('WINLINK1', article('WINLINK1'));
    mock.children.set('WINLINK1', [pdf('WINFILE1', {
      linkMode: 'linked_file',
      path: 'E:\\Zotero Attachment\\Hansen et al.pdf',
    })]);
    const directory = await mock.init(itemsScope(['WINLINK1']));
    const result = await buildReviewCorpus(directory, mock.ctx, { zotero_data_dir: zoteroData });
    const failure = result.failures.find((entry) => entry.item_key === 'WINLINK1');
    expect(failure?.reasons.some((reason) => reason.startsWith('linked_file_absolute_foreign_path'))).toBe(true);
    expect(failure?.reasons.some((reason) => reason.includes('E:\\'))).toBe(true);
  });
});
