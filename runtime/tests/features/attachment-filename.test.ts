import { describe, expect, it } from 'vitest';
import { zoteroAttachmentFilename } from '../../src/features/fulltext/attachment-filename.js';

const HASH = 'a'.repeat(64);

function name(overrides: Record<string, unknown> = {}) {
  return zoteroAttachmentFilename({ sha256: HASH, itemKey: 'ABCD1234', ...overrides });
}

describe('zotero attachment filenames', () => {
  it('builds Author-Year-ShortTitle and keeps Windows-safe characters', () => {
    expect(name({
      creators: [{ creatorType: 'author', firstName: 'Ada', lastName: 'Smith' }],
      date: '2024-03-01',
      title: 'CRISPR delivery in liver',
    })).toBe('Smith-2024-CRISPR-delivery-in-liver.pdf');
  });

  it('prefers the first author over an earlier editor and accepts a single-field name', () => {
    expect(name({
      creators: [
        { creatorType: 'editor', lastName: 'Editor' },
        { creatorType: 'author', name: "World Health Organization" },
      ],
      date: 'May 1999',
      title: 'Guideline',
    })).toBe('World-Health-Organization-1999-Guideline.pdf');
  });

  it('replaces Windows-illegal characters and keeps letters outside ASCII', () => {
    expect(name({
      creators: [{ creatorType: 'author', lastName: '张' }],
      date: '2020',
      title: 'A<B>C:D"E/F\\G|H?I*J 肝癌综述',
    })).toBe('张-2020-A-B-C-D-E-F-G-H-I-J-肝癌综述.pdf');
    expect(name({
      creators: [{ lastName: "O'Brien" }],
      date: '2019',
      title: 'Hello...',
    })).toBe('O-Brien-2019-Hello.pdf');
  });

  it('caps the filename at 100 characters without dropping the author or year', () => {
    const filename = name({
      creators: [{ lastName: 'Smith' }],
      date: '2024',
      title: 'Word '.repeat(80),
    });
    expect(filename.length).toBeLessThanOrEqual(100);
    expect(filename.startsWith('Smith-2024-')).toBe(true);
    expect(filename.endsWith('.pdf')).toBe(true);
    expect(filename.endsWith('-.pdf')).toBe(false);
    expect(filename).not.toMatch(/[<>:"/\\|?*\u0000-\u001f]/);
  });

  it('omits missing author or year and still uses a readable title', () => {
    expect(name({ title: 'Example article' })).toBe('Example-article.pdf');
    expect(name({ date: '2024', title: 'Example article' })).toBe('2024-Example-article.pdf');
  });

  it('falls back to the DOI, then the item key, then the hash', () => {
    expect(name({ title: '***', doi: 'https://doi.org/10.1000/example' })).toBe('10-1000-example.pdf');
    expect(name({ title: '***', doi: '', itemKey: 'ABCD1234' })).toBe('ABCD1234.pdf');
    expect(name({ title: '***', doi: '', itemKey: '', sha256: HASH })).toBe(`${HASH}.pdf`);
  });

  it('does not use a Windows reserved device name', () => {
    expect(name({ title: 'CON', doi: '10.1000/example', itemKey: 'ABCD1234' })).toBe('10-1000-example.pdf');
    expect(name({ title: 'CON', doi: '', itemKey: '', sha256: HASH })).toBe(`${HASH}.pdf`);
  });
});
