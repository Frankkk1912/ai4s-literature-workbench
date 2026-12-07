import { beforeEach, expect, it, vi } from 'vitest';
import type { LookupFunction } from 'node:net';
import { SafeHttpClient } from '../src/lib/safe-fetch.js';

const { createAgent } = vi.hoisted(() => ({
  createAgent: vi.fn(function (_options: unknown) { return { destroy: vi.fn(async () => {}) }; }),
}));
vi.mock('undici', () => ({ Agent: createAgent, fetch: vi.fn() }));

beforeEach(() => {
  createAgent.mockClear();
});

it('reports Content-Type and final URL when a /pdf/ URL returns HTML', async () => {
  const http = new SafeHttpClient({
    timeoutMs: 200,
    lookupImpl: async () => [{ address: '93.184.216.34' }],
    fetchImpl: async () => new Response(
      '<!DOCTYPE html><html><body>Preparing to download ...</body></html>',
      { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } },
    ),
  });
  await expect(http.get('https://pmc.ncbi.nlm.nih.gov/articles/PMC4594688/pdf/', 'application/pdf', 100_000, { pdf: true }))
    .rejects.toMatchObject({
      code: 'DOWNLOAD_NOT_PDF',
      message: expect.stringMatching(/Content-Type: text\/html.*final URL: https:\/\/pmc\.ncbi\.nlm\.nih\.gov\/articles\/PMC4594688\/pdf\//is),
    });
});

it('passes a per-hop pinned dispatcher to fetch while preserving URL host and TLS settings', async () => {
  const resolve = vi.fn(async (host: string) => host === 'example.edu'
    ? [{ address: '93.184.216.34' }] : [{ address: '8.8.8.8' }, { address: '2606:4700::1111' }]);
  const opened: string[] = [];
  const http = new SafeHttpClient({
    timeoutMs: 200, lookupImpl: resolve, tls: { rejectUnauthorized: true, ca: 'fixture ca' },
    fetchImpl: async (url, init) => {
      const index = opened.push(url.href) - 1;
      const options = createAgent.mock.calls[index]![0] as { connect: { lookup: LookupFunction; ca: string; rejectUnauthorized: boolean } };
      expect(init.dispatcher).toBe(createAgent.mock.results[index]?.value);
      expect(init.redirect).toBe('manual');
      expect(options.connect).toMatchObject({ ca: 'fixture ca', rejectUnauthorized: true });
      const addresses = await new Promise((done, reject) => {
        options.connect.lookup(url.hostname, { all: true }, (error, addresses) => error ? reject(error) : done(addresses));
      });
      expect(addresses).toEqual(index === 0 ? [{ address: '93.184.216.34', family: 4 }]
        : [{ address: '8.8.8.8', family: 4 }, { address: '2606:4700::1111', family: 6 }]);
      options.connect.lookup('unvalidated.example', {}, (error) => expect(error).toMatchObject({ code: 'UNSAFE_DOWNLOAD_URL' }));
      return index === 0
        ? new Response(null, { status: 302, headers: { location: 'https://publisher.example/article.pdf' } })
        : new Response('%PDF-1.4');
    },
  });

  await expect(http.get('https://example.edu/resolver', 'application/pdf', 100, { pdf: true })).resolves.toBeDefined();
  expect(opened).toEqual(['https://example.edu/resolver', 'https://publisher.example/article.pdf']);
  expect(resolve.mock.calls).toEqual([['example.edu'], ['publisher.example']]);
});

it.each(['http://[::ffff:127.0.0.1]/', 'http://[fe90::1]/', 'http://[::]/', 'http://localhost./', 'http://2130706433/'])(
  'rejects nonpublic address %s before fetch', async (url) => {
    const fetchImpl = vi.fn();
    const http = new SafeHttpClient({ timeoutMs: 200, fetchImpl, lookupImpl: vi.fn() });
    await expect(http.get(url, '*/*', 100)).rejects.toMatchObject({ code: 'UNSAFE_DOWNLOAD_URL' });
    expect(fetchImpl).not.toHaveBeenCalled();
  },
);

it('rejects a mixed public/private DNS result and enforces the streamed size limit', async () => {
  const fetchImpl = vi.fn(async () => new Response('body without a content length'));
  const mixed = new SafeHttpClient({
    timeoutMs: 200, fetchImpl, lookupImpl: async () => [{ address: '93.184.216.34' }, { address: '127.0.0.1' }],
  });
  await expect(mixed.get('https://example.edu', '*/*', 100)).rejects.toMatchObject({ code: 'UNSAFE_DOWNLOAD_URL' });
  expect(fetchImpl).not.toHaveBeenCalled();
  const publicOnly = new SafeHttpClient({ timeoutMs: 200, fetchImpl, lookupImpl: async () => [{ address: '93.184.216.34' }] });
  await expect(publicOnly.get('https://example.edu', '*/*', 10)).rejects.toMatchObject({ code: 'DOWNLOAD_TOO_LARGE' });
});

it('does not infer a login wall from the institutional URL path alone', async () => {
  const fetchImpl = async () => new Response('<html><title>Article abstract</title></html>', { headers: { 'content-type': 'text/html' } });
  const http = new SafeHttpClient({ timeoutMs: 200, fetchImpl, lookupImpl: async () => [{ address: '93.184.216.34' }] });
  await expect(http.get('https://example.edu/login?url=article', '*/*', 100, { institutional: true }))
    .resolves.toMatchObject({ contentType: 'text/html' });
});
