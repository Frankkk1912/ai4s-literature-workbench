import { describe, it, expect, vi } from 'vitest';
import { StyleResolver } from '../../src/features/citation/styles.js';

const style = (body: string) => `<style xmlns="http://purl.org/net/xbiblio/csl">${body}</style>`;

describe('StyleResolver', () => {
  it('resolves common aliases and passes through ids', () => {
    const r = new StyleResolver();
    expect(r.resolveId('APA 7th')).toBe('apa');
    expect(r.resolveId('apa7')).toBe('apa');
    expect(r.resolveId('IEEE')).toBe('ieee');
    expect(r.resolveId('Chicago')).toBe('chicago-note-bibliography');
    expect(r.resolveId('some-custom-style')).toBe('some-custom-style');
    expect(r.resolveId('http://www.zotero.org/styles/vancouver')).toBe('vancouver');
    expect(r.resolveId('https://www.zotero.org/styles/nature')).toBe('nature');
    expect(() => r.resolveId('../nature')).toThrow('CSL style ID');
    expect(() => r.resolveId('https://example.org/styles/nature')).toThrow('CSL style ID');
  });

  it('fetches and caches a style', async () => {
    const fetchImpl = vi.fn(async () => new Response(style('real')));
    const r = new StyleResolver({ fetchImpl });
    const a = await r.fetchStyle('nature');
    const b = await r.fetchStyle('nature');
    expect(a).toContain('real');
    expect(b).toBe(a);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(fetchImpl).toHaveBeenCalledWith('https://www.zotero.org/styles/nature', expect.anything());
  });

  it('falls back to GitHub for both a dependent style and its parent', async () => {
    const dependent = style('<info><link rel="independent-parent" href="http://www.zotero.org/styles/nature"/></info>');
    const raw = 'https://raw.githubusercontent.com/citation-style-language/styles/master';
    const fetchImpl = vi.fn(async (url: string) => {
      if (url === `${raw}/dependent/nature-biotechnology.csl`) return new Response(dependent);
      if (url === `${raw}/nature.csl`) return new Response(style('PARENT'));
      return new Response('nope', { status: 404 });
    });
    const r = new StyleResolver({ fetchImpl });
    const xml = await r.fetchStyle('nature-biotechnology');
    expect(xml).toContain('PARENT');
  });

  it('falls back to en-US when a locale is missing', async () => {
    const fetchImpl = vi.fn(async (url: string) =>
      url.includes('en-US') ? new Response('<locale>en</locale>', { status: 200 }) : new Response('x', { status: 404 }),
    );
    const r = new StyleResolver({ fetchImpl: fetchImpl as any });
    const xml = await r.fetchLocale('zz-ZZ');
    expect(xml).toContain('en');
  });
});
