export interface BbtClientOptions {
  port?: number;
  baseUrl?: string;
  fetchImpl?: typeof fetch;
}

/**
 * Minimal client for the Better BibTeX endpoints exposed by the desktop Zotero
 * process at 127.0.0.1:<port>/better-bibtex. Local-only; used by zotero_export
 * format:"better-biblatex". Verify the JSON-RPC shape against current BBT docs.
 *
 * JSON-RPC shape verified against https://retorque.re/zotero-better-bibtex/exporting/json-rpc/
 * (2026-05-30): endpoint POST /better-bibtex/json-rpc; item.export(citekeys: string[],
 * translator: string) -> string; item.citationkey(item_keys: string[]) -> { [itemKey]: citekey };
 * item.search(terms) used for the liveness ping.
 */
export class BbtClient {
  private readonly base: string;
  private readonly fetchImpl: typeof fetch;

  constructor(opts: BbtClientOptions = {}) {
    this.base = opts.baseUrl ?? `http://127.0.0.1:${opts.port ?? 23119}/better-bibtex`;
    this.fetchImpl = opts.fetchImpl ?? fetch;
  }

  async ping(): Promise<boolean> {
    try {
      const res = await this.fetchImpl(`${this.base}/json-rpc`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', method: 'item.search', params: [''], id: 0 }),
      });
      return res.ok;
    } catch {
      return false;
    }
  }

  /** Map Zotero item keys to BBT citation keys. */
  async citationKeys(itemKeys: string[]): Promise<string[]> {
    const keys = await this.citationKeyMap(itemKeys);
    return itemKeys.flatMap((key) => keys.get(key) ?? []);
  }

  async citationKeyMap(itemKeys: string[]): Promise<Map<string, string>> {
    const json = await this.rpc('item.citationkey', [itemKeys], AbortSignal.timeout(3_000));
    const keys = new Map<string, string>();
    for (const key of itemKeys) {
      if (typeof json?.[key] === 'string' && json[key]) keys.set(key, json[key]);
    }
    return keys;
  }

  /** BBT takes desktop library IDs, which differ from public group IDs. */
  async namedLibraryId(name: string): Promise<number | undefined> {
    const libraries = await this.rpc('user.groups', [false], AbortSignal.timeout(3_000));
    if (!Array.isArray(libraries)) return;
    const matches = libraries.filter((entry) => entry?.name === name && Number.isSafeInteger(entry.id) && entry.id > 0);
    if (matches.length === 1) return matches[0].id;
  }

  /** Export the given citation keys with a translator (default better-biblatex). */
  async exportItems(opts: { citekeys: string[]; translator?: string }): Promise<string> {
    const result = await this.rpc('item.export', [opts.citekeys, opts.translator ?? 'better-biblatex']);
    if (typeof result === 'string') return result;
    if (Array.isArray(result)) return String(result[0] ?? '');
    return String(result ?? '');
  }

  private async rpc(method: string, params: unknown[], signal?: AbortSignal): Promise<any> {
    const res = await this.fetchImpl(`${this.base}/json-rpc`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', method, params, id: 1 }),
      signal,
    });
    if (!res.ok) throw new Error(`Better BibTeX JSON-RPC ${method} failed (${res.status}).`);
    const json = (await res.json()) as any;
    if (json.error) throw new Error(`Better BibTeX error: ${json.error.message ?? JSON.stringify(json.error)}`);
    return json.result;
  }
}
