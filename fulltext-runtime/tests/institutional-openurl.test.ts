import { describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../src/config.js';
import type { FetchRecord } from '../src/domain.js';
import { InstitutionalOpenUrl } from '../src/providers/institutional-openurl.js';
import { OaAdapter } from '../src/providers/oa.js';

const record: FetchRecord = {
  evidenceId: 'article', zoteroItemKey: 'ABCD1234', doi: 'https://doi.org/10.1000/Example',
  pmid: '45678', title: 'Article title', itemType: 'journalArticle', candidateUrls: [],
};

describe('institutional resolver', () => {
  it('expands raw and encoded IDs and URLs, and encodes repeatable OpenURL identifiers', () => {
    const provider = new InstitutionalOpenUrl('https://example.edu/{doi}/{pmid}?doi={doi_encoded}&pmid={pmid_encoded}&url={url_encoded}&{openurl_query}');
    const [candidate] = provider.resolve(record);
    expect(candidate).toMatchObject({ provider: 'institutional-openurl', accessMode: 'direct_entitled_network', fileRole: 'main_article' });
    const url = new URL(candidate!.url);
    expect(url.pathname).toBe('/10.1000/example/45678');
    expect(url.search).toContain('doi=10.1000%2Fexample&pmid=45678&url=https%3A%2F%2Fdoi.org%2F10.1000%2Fexample');
    expect(url.searchParams.getAll('rft_id')).toEqual(['info:doi/10.1000/example', 'info:pmid/45678']);
    expect(url.searchParams.get('url_ver')).toBe('Z39.88-2004');
    expect(new InstitutionalOpenUrl('https://example.edu/?destination={url}').resolve(record)[0]?.url)
      .toBe('https://example.edu/?destination=https://doi.org/10.1000/example');
  });

  it('skips a template with a missing required identifier and allows optional PMID in OpenURL', () => {
    const noPmid = { ...record, pmid: undefined };
    expect(new InstitutionalOpenUrl('https://example.edu/?pmid={pmid}').resolve(noPmid)).toEqual([]);
    const provider = new InstitutionalOpenUrl('https://example.edu/?{openurl_query}');
    expect(new URL(provider.resolve(noPmid)[0]!.url).searchParams.getAll('rft_id')).toEqual(['info:doi/10.1000/example']);
    expect(new URL(provider.resolve({ ...record, doi: undefined })[0]!.url).searchParams.getAll('rft_id')).toEqual(['info:pmid/45678']);
  });

  it.each([
    'file:///etc/{doi}', 'https://user:pass@example.edu/{doi}', 'https://{pmid}.example.edu/pdf',
    'https://example.edu:{pmid}/pdf', 'https://example.edu/{DOI}', 'https://example.edu\\@other.example.edu/?{doi}',
  ])('rejects invalid resolver syntax without revealing the template', (template) => {
    expect(() => new InstitutionalOpenUrl(template)).toThrow();
    try { new InstitutionalOpenUrl(template); } catch (error) {
      expect(String(error)).not.toContain(template);
    }
  });

  it('checks the expanded institutional host on the shared HTTP path', async () => {
    const provider = new InstitutionalOpenUrl('https://example.edu/?doi={doi_encoded}');
    const fetchImpl = vi.fn();
    const adapter = new OaAdapter({
      maxBytes: 1024, timeoutMs: 100, lookupImpl: async () => [{ address: '192.168.0.1' }], fetchImpl,
    });
    await expect(adapter.download(provider.resolve(record)[0]!)).rejects.toMatchObject({ code: 'UNSAFE_DOWNLOAD_URL' });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('supports default settings, login-only settings, and template-origin fallback', () => {
    const unset = loadConfig({ LITERATURE_FULLTEXT_INSTITUTIONAL_RESOLVER_URL_TEMPLATE: '${user_config.institutional_resolver_url_template}' });
    expect(unset.institutionalLoginUrl).toBeUndefined();
    expect(unset.institutionalResolver).toBeUndefined();
    const loginOnly = loadConfig({ LITERATURE_FULLTEXT_INSTITUTIONAL_LOGIN_URL: 'https://example.edu/gateway?a=1&b=%22' });
    expect(loginOnly.institutionalLoginUrl).toBe('https://example.edu/gateway?a=1&b=%22');
    expect(loginOnly.institutionalResolver).toBeUndefined();
    const template = loadConfig({
      LITERATURE_FULLTEXT_INSTITUTIONAL_RESOLVER_URL_TEMPLATE: 'https://example.edu/resolve?{openurl_query}',
      LITERATURE_FULLTEXT_INSTITUTIONAL_RESOLVER_NAME: 'Example University',
    });
    expect(template.institutionalLoginUrl).toBe('https://example.edu');
    expect(template.institutionalResolver?.name).toBe('Example University');
  });
});
