import { lookup } from 'node:dns/promises';
import { BlockList, isIP, type LookupFunction } from 'node:net';
import { Agent, fetch, type RequestInit } from 'undici';
import type { FileRole } from '../domain.js';
import { FulltextError } from '../errors.js';
import { HostRateLimiter, type HostRateLimiterOptions } from './rate-limit.js';
import type { TlsConnectOptions } from './tls.js';

const NON_PUBLIC = new BlockList();
for (const [subnet, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24],
  ['203.0.113.0', 24], ['224.0.0.0', 3],
] as const) NON_PUBLIC.addSubnet(subnet, prefix);
for (const [subnet, prefix] of [
  ['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20],
] as const) NON_PUBLIC.addSubnet(subnet, prefix, 'ipv6');
const GLOBAL_IPV6 = new BlockList();
GLOBAL_IPV6.addSubnet('2000::', 3, 'ipv6');

const REDIRECTS = new Set([301, 302, 303, 307, 308]);
type LookupLike = (hostname: string) => Promise<Array<{ address: string }>>;
type HttpResponse = Pick<Response, 'status' | 'ok' | 'body'> & { headers: Pick<Headers, 'get'> };
type FetchLike = (url: URL, init: RequestInit) => Promise<HttpResponse>;
type HopResult = { location: string } | { bytes: Uint8Array; contentType: string | null; finalUrl: string; httpStatus: number };

export function parseHttpUrl(value: string, base?: URL): URL {
  let url: URL;
  try { url = new URL(value, base); }
  catch { throw new FulltextError('UNSAFE_DOWNLOAD_URL'); }
  if (!['http:', 'https:'].includes(url.protocol) || !url.hostname || url.username || url.password) {
    throw new FulltextError('UNSAFE_DOWNLOAD_URL');
  }
  return url;
}

export function classifyUrl(url: URL): FileRole {
  // Some publishers encode parts of their download path.
  let path = url.pathname;
  try { path = decodeURIComponent(path); } catch { /* keep the original path */ }
  if (/supplement|supporting[-_]?info|supp[-_]/i.test(path)) return 'supplement';
  if (/correction|erratum|corrigendum/i.test(path)) return 'correction';
  if (/(?:^|\/)(?:editorial|cover)(?:[/.\-_]|$)/i.test(path)) return 'editorial_or_cover';
  return 'main_article';
}

async function resolvePublicAddresses(hostname: string, resolve: LookupLike) {
  if (/(^|\.)localhost\.?$/i.test(hostname)) throw new FulltextError('UNSAFE_DOWNLOAD_URL');
  const entries = isIP(hostname) ? [{ address: hostname }] : await resolve(hostname);
  const addresses = entries.map(({ address }) => ({ address, family: isIP(address) }));
  if (!addresses.length || addresses.some(({ address, family }) => {
    if (family === 4) return NON_PUBLIC.check(address);
    return family !== 6 || !GLOBAL_IPV6.check(address, 'ipv6') || NON_PUBLIC.check(address, 'ipv6');
  })) throw new FulltextError('UNSAFE_DOWNLOAD_URL');
  return addresses;
}

function pinnedLookup(host: string, addresses: Awaited<ReturnType<typeof resolvePublicAddresses>>): LookupFunction {
  return (hostname, options, callback) => {
    const matching = addresses.filter(({ family }) => !options.family || options.family === family);
    const first = matching[0];
    if (hostname !== host || !first) {
      callback(new FulltextError('UNSAFE_DOWNLOAD_URL'), '');
      return;
    }
    if (options.all) callback(null, matching);
    else callback(null, first.address, first.family);
  };
}

async function readBytes(response: HttpResponse, maxBytes: number, prefixOnly = false): Promise<Uint8Array> {
  const length = Number(response.headers.get('content-length'));
  if (!prefixOnly && length > maxBytes) throw new FulltextError('DOWNLOAD_TOO_LARGE');
  if (!response.body) return new Uint8Array();
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (size < maxBytes || !prefixOnly) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!prefixOnly && size + value.byteLength > maxBytes) throw new FulltextError('DOWNLOAD_TOO_LARGE');
      const chunk = prefixOnly ? value.subarray(0, maxBytes - size) : value;
      chunks.push(chunk);
      size += chunk.byteLength;
    }
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
  return Buffer.concat(chunks, size);
}

function institutionalGate(response: HttpResponse, url: URL, bytes: Uint8Array): void {
  if (response.headers.get('cf-mitigated') === 'challenge') throw new FulltextError('CAPTCHA_OR_CHALLENGE');
  const body = new TextDecoder().decode(bytes.subarray(0, 32_768));
  if (body.startsWith('%PDF-')) return;
  const html = /(?:text\/html|application\/xhtml)/i.test(response.headers.get('content-type') ?? '')
    || /<(?:!doctype\s+html|html\b|form\b|title\b)/i.test(body);
  if (html && /cf-chl-|<(?:title|h1)[^>]*>\s*(?:just a moment|verify (?:that )?you are human|captcha)\b/i.test(body)) {
    throw new FulltextError('CAPTCHA_OR_CHALLENGE');
  }
  if (response.status === 401 || (html && (
    /<input\b[^>]*\btype\s*=\s*["']?password\b/i.test(body)
    || /<(?:title|h1)[^>]*>\s*(?:sign[ -]in|log[ -]in|institutional login)\b/i.test(body)
    || (/\/(?:login|logon|signin|sign-in|sso|saml2?)(?:[/.\-_]|$)/i.test(url.pathname)
      && /\b(?:sign[ -]in|log[ -]in|authenticate)\b/i.test(body))
  ))) throw new FulltextError('AUTH_REQUIRED');
}

/**
 * Some hosts (PMC among them) answer a PDF URL with an HTML page such as
 * "Preparing to download..." that only a browser can complete. Fail that
 * candidate early with a clear reason instead of handing HTML to the parser
 * (which would look like a corrupt PDF).
 */
function rejectHtmlInsteadOfPdf(response: HttpResponse, bytes: Uint8Array, finalUrl: string): void {
  const head = new TextDecoder('latin1').decode(bytes.subarray(0, 2048));
  if (head.trimStart().startsWith('%PDF-') || head.includes('%PDF-')) return;
  const contentType = response.headers.get('content-type') ?? 'unknown';
  const html = /(?:text\/html|application\/xhtml)/i.test(contentType)
    || /<(?:!doctype\s+html|html\b|head\b|body\b)/i.test(head);
  if (html) {
    throw new FulltextError(
      'DOWNLOAD_NOT_PDF',
      `The PDF URL returned an HTML page instead of a PDF (Content-Type: ${contentType}; final URL: ${finalUrl}). This is usually a publisher interstitial or bot-protection page, not a corrupt file.`,
      { httpStatus: response.status },
    );
  }
}

export interface SafeHttpOptions extends Omit<HostRateLimiterOptions, 'policy'> {
  timeoutMs: number;
  rateLimit?: HostRateLimiterOptions['policy'];
  tls?: TlsConnectOptions;
  lookupImpl?: LookupLike;
  fetchImpl?: FetchLike;
}

export class SafeHttpClient {
  readonly limiter: HostRateLimiter;
  private readonly resolve: LookupLike;
  private readonly fetch: FetchLike;

  constructor(private readonly options: SafeHttpOptions) {
    this.limiter = new HostRateLimiter({ policy: options.rateLimit, now: options.now, sleep: options.sleep });
    this.resolve = options.lookupImpl ?? ((host) => lookup(host, { all: true }));
    this.fetch = options.fetchImpl ?? fetch;
  }

  async get(value: string, accept: string, maxBytes: number, options: { pdf?: boolean; institutional?: boolean } = {}) {
    let url = parseHttpUrl(value);
    for (let hop = 0; hop < 6; hop += 1) {
      const host = url.hostname.replace(/^\[|\]$/g, '');
      const rateLimitHost = host.replace(/\.$/, '');
      const addresses = await resolvePublicAddresses(host, this.resolve);
      const result = await this.limiter.run<HopResult>(rateLimitHost, async () => {
        // Each hop has a fresh direct dispatcher. Keep the original URL for
        // Host and TLS identity, and let the socket use only checked addresses.
        const dispatcher = new Agent({ connect: { ...this.options.tls, lookup: pinnedLookup(host, addresses) } });
        let response: HttpResponse | undefined;
        try {
          response = await this.fetch(url, {
            method: 'GET', redirect: 'manual', signal: AbortSignal.timeout(this.options.timeoutMs), dispatcher,
            headers: { Accept: accept, 'User-Agent': 'AI4S-Literature-Fulltext-MCP/0.1' },
          });
          if (REDIRECTS.has(response.status)) {
            const location = response.headers.get('location');
            if (!location) throw new FulltextError('PUBLISHER_ROUTE_CHANGED');
            return { location };
          }
          if (response.status === 403 || response.status === 429) {
            this.limiter.reportBlocked(rateLimitHost, `Host ${rateLimitHost} returned HTTP ${response.status}; this host is being paused for the cooldown window.`);
          }
          if (options.institutional && (response.status === 401 || response.status === 403 || response.status === 429)) {
            const prefix = await readBytes(response, 32_768, true).catch(() => new Uint8Array());
            institutionalGate(response, url, prefix);
          }
          if (response.status === 403 || response.status === 429) {
            throw new FulltextError('RATE_LIMITED', undefined, { httpStatus: response.status });
          }
          if (!response.ok) {
            throw new FulltextError('NO_OPEN_ACCESS_COPY', undefined, { httpStatus: response.status });
          }
          if (options.pdf && classifyUrl(url) !== 'main_article') {
            throw new FulltextError('MAIN_ARTICLE_NOT_VERIFIED', undefined, { httpStatus: response.status });
          }
          const bytes = await readBytes(response, maxBytes);
          if (options.institutional) institutionalGate(response, url, bytes);
          if (options.pdf) rejectHtmlInsteadOfPdf(response, bytes, url.href);
          return {
            bytes,
            contentType: response.headers.get('content-type'),
            finalUrl: url.href,
            httpStatus: response.status,
          };
        } finally {
          await response?.body?.cancel().catch(() => undefined);
          await dispatcher.destroy();
        }
      });
      if ('bytes' in result) return result;
      url = parseHttpUrl(result.location, url);
    }
    throw new FulltextError('PUBLISHER_ROUTE_CHANGED');
  }
}
