import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { FulltextBroker } from '../src/broker.js';
import { loadConfig } from '../src/config.js';
import { sha256 } from '../src/lib/canonical.js';
import { OaAdapter } from '../src/providers/oa.js';
import { createServer } from '../src/server.js';
import { createSystemBrowser } from '../src/session/system-browser.js';
import { FulltextStore } from '../src/store.js';

const URL_WITH_QUERY = 'https://example.edu/gateway?a=1&b=%22hello%22&c=%24%28test%29';
const clients: Client[] = [];
const directories: string[] = [];

afterEach(async () => {
  await Promise.all(clients.splice(0).map((client) => client.close()));
  await Promise.all(directories.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function connect(env: NodeJS.ProcessEnv, browser = createSystemBrowser({ platform: 'linux', env: {} }), entitled = () => false) {
  const root = await mkdtemp(join(tmpdir(), 'fulltext-session-'));
  directories.push(root);
  const config = loadConfig(env);
  const fetchImpl = vi.fn(async (url: URL) => {
    if (url.hostname === 'www.ebi.ac.uk') return new Response('{}');
    return entitled() ? new Response('%PDF-1.4 fixture')
      : new Response('<html><input type="password"></html>', { headers: { 'content-type': 'text/html' } });
  });
  const broker = new FulltextBroker(new FulltextStore(join(root, 'data'), join(root, 'exchange')),
    new OaAdapter({
      fetchImpl, lookupImpl: async () => [{ address: '93.184.216.34' }],
      maxBytes: 10_000, timeoutMs: 200, rateLimit: { minIntervalMs: 0 },
    }),
    async (bytes) => ({
      sha256: sha256(bytes), md5: 'b'.repeat(32), bytes: bytes.byteLength, pageCount: 1,
      level: 'strong_identifier', doiMatch: true, titleMatch: true,
    }), { resolver: config.institutionalResolver, loginUrl: config.institutionalLoginUrl, browser });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'fulltext-test', version: '1.0.0' });
  clients.push(client);
  await createServer(broker).connect(serverTransport);
  await client.connect(clientTransport);
  return {
    fetchImpl,
    call: async (name: string, args: Record<string, unknown> = {}) => client.callTool({ name, arguments: args }),
  };
}

async function waitFor(h: Awaited<ReturnType<typeof connect>>, jobId: unknown, state: string) {
  for (let attempt = 0; attempt < 400; attempt += 1) {
    const result = await h.call('fulltext_job_status', { job_id: jobId });
    if (result.structuredContent?.state === state) return result.structuredContent;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`Timed out reaching ${state}.`);
}

it('reports missing settings and handles configured login without a desktop', async () => {
  const unset = await connect({});
  expect(await unset.call('fulltext_session_open')).toMatchObject({
    isError: true, structuredContent: { error_code: 'INSTITUTION_ACCESS_UNAVAILABLE', browser_launch_accepted: false },
  });
  const headless = await connect({ LITERATURE_FULLTEXT_INSTITUTIONAL_LOGIN_URL: URL_WITH_QUERY });
  expect((await headless.call('fulltext_capabilities')).structuredContent).toMatchObject({
    institutional_resolver_configured: false, institutional_browser_available: false,
    institutional_session_mode: 'system_default_browser', institutional_cookie_jar: false,
  });
  expect(await headless.call('fulltext_session_open')).toMatchObject({
    isError: true, structuredContent: { error_code: 'BROWSER_LAUNCH_FAILED', desktop_launcher_available: false, browser_launch_accepted: false },
  });
});

it('passes a login-only URL unchanged and characterizes launch failure separately from job auth', async () => {
  const run = vi.fn(async () => {});
  const browser = createSystemBrowser({ platform: 'darwin', run, env: {} });
  const h = await connect({ LITERATURE_FULLTEXT_INSTITUTIONAL_LOGIN_URL: URL_WITH_QUERY }, browser);
  const result = await h.call('fulltext_session_open', { institution: 'Example University' });
  expect(run).toHaveBeenCalledWith('open', [URL_WITH_QUERY], {});
  expect(result.structuredContent).toMatchObject({
    state: 'visible_browser_ready', resolver_configured: false, browser_launch_accepted: true, desktop_launcher_available: true,
  });
  expect(JSON.stringify(result)).not.toContain(URL_WITH_QUERY);
  expect(h.fetchImpl).not.toHaveBeenCalled();

  run.mockRejectedValueOnce(new Error(`Failure while opening ${URL_WITH_QUERY}`));
  const failed = await h.call('fulltext_session_open');
  expect(failed).toMatchObject({ isError: true, structuredContent: {
    state: 'unavailable', error_code: 'BROWSER_LAUNCH_FAILED', browser_launch_accepted: false, desktop_launcher_available: false,
  } });
  expect((await h.call('fulltext_capabilities')).structuredContent?.institutional_browser_available).toBe(false);
  expect(JSON.stringify(failed)).not.toContain(URL_WITH_QUERY);
});

it('passes a Windows query string as data to the default handler', async () => {
  const run = vi.fn(async () => {});
  const browser = createSystemBrowser({ platform: 'win32', run, env: {} });
  await browser.openUrl(URL_WITH_QUERY);
  expect(run).toHaveBeenCalledOnce();
  expect(run).toHaveBeenCalledWith('C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
    ['-NoProfile', '-NonInteractive', '-Command', 'Start-Process -FilePath $env:AI4S_FULLTEXT_BROWSER_URL -ErrorAction Stop'],
    { AI4S_FULLTEXT_BROWSER_URL: URL_WITH_QUERY });
});

it('keeps browser sign-in separate and reuses the old job until a new request ID is submitted', async () => {
  const run = vi.fn(async () => {});
  const browser = createSystemBrowser({ platform: 'linux', run, env: { DISPLAY: ':1' } });
  let campusNetwork = false;
  const h = await connect({ LITERATURE_FULLTEXT_INSTITUTIONAL_RESOLVER_URL_TEMPLATE: 'https://example.edu/resolve?pmid={pmid}' },
    browser, () => campusNetwork);
  const input = {
    request_id: 'a'.repeat(64), route_policy: 'oa_then_institutional',
    records: [{ evidence_id: 'article', zotero_item_key: 'ABCD1234', doi: '10.1000/example', pmid: '123',
      title: 'Example title', item_type: 'journalArticle' }],
  };
  const jobId = (await h.call('fulltext_fetch_submit', input)).structuredContent?.job_id;
  await waitFor(h, jobId, 'auth_required');
  const launch = (await h.call('fulltext_session_open')).structuredContent;
  expect(run).toHaveBeenCalledWith('xdg-open', ['https://example.edu'], { DISPLAY: ':1' });
  expect(launch).toMatchObject({ state: 'visible_browser_ready', institutional_cookie_jar: false });
  expect(launch?.next_action).toMatch(/cookie-only access.*Zotero Find Available PDF.*campus VPN\/IP.*unverified items with a new request_id/);
  expect(launch).not.toHaveProperty('job_id');
  campusNetwork = true;
  const repeat = (await h.call('fulltext_fetch_submit', input)).structuredContent;
  expect(repeat).toMatchObject({ job_id: jobId, state: 'auth_required', reused: true, message: expect.stringContaining('new request_id') });
  expect(h.fetchImpl).toHaveBeenCalledTimes(2);
  const fresh = (await h.call('fulltext_fetch_submit', { ...input, request_id: 'b'.repeat(64) })).structuredContent;
  expect(fresh).toMatchObject({ reused: false });
  expect(fresh?.job_id).not.toBe(jobId);
  await waitFor(h, fresh?.job_id, 'complete');
  expect(h.fetchImpl.mock.calls.at(-1)?.[0].searchParams.get('pmid')).toBe('123');
});

it('rejects candidate_urls-only records and says an identifier is required', async () => {
  const h = await connect({});
  const result = await h.call('fulltext_fetch_submit', {
    request_id: 'c'.repeat(64),
    route_policy: 'oa_only',
    records: [{
      evidence_id: 'manual-only',
      zotero_item_key: 'ABCD1234',
      title: 'Manual URL only',
      item_type: 'journalArticle',
      candidate_urls: ['https://oa.example.org/article.pdf'],
    }],
  });
  expect(result.isError).toBe(true);
  const text = JSON.stringify(result.content ?? result);
  expect(text).toMatch(/identifier/i);
  expect(text).toMatch(/DOI|PMID|arXiv|repository/i);
});
