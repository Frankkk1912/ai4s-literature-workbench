import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, normalize, resolve } from 'node:path';

export interface DetectedZoteroDataDir {
  zotero_data_dir: string;
  linked_attachment_base_dir?: string;
  source: 'env' | 'local-api' | 'prefs' | 'default';
}

export interface DetectZoteroDataDirOptions {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  home?: string;
  port?: number;
  fetchImpl?: typeof fetch;
  /** When false, do not ask the running Zotero. */
  probeLocalApi?: boolean;
  roots?: string[];
}

interface ProfileHit {
  dir: string;
  locked: boolean;
  dataDir?: string;
  base?: string;
}

let cache: { key: string; at: number; value: DetectedZoteroDataDir | undefined } | undefined;

export function clearZoteroDataDirCache(): void {
  cache = undefined;
}

function readText(path: string): string {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return '';
  }
}

function hasLibrary(dir: string | undefined): dir is string {
  return typeof dir === 'string' && dir.length > 0 && existsSync(join(dir, 'zotero.sqlite'));
}

/** Last `user_pref` wins, so user.js overrides prefs.js when the texts are concatenated. */
export function lastZoteroPref(text: string, name: string): string | boolean | undefined {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(String.raw`^user_pref\("${escaped}",\s*(true|false|"(?:\\.|[^"\\])*")\);\s*$`, 'gm');
  let found: string | boolean | undefined;
  for (const match of text.matchAll(re)) {
    const raw = match[1] ?? '';
    if (raw === 'true') found = true;
    else if (raw === 'false') found = false;
    else {
      try {
        const parsed = JSON.parse(raw) as unknown;
        if (typeof parsed === 'string') found = parsed;
      } catch {
        // Ignore a pref line that is not a JSON string.
      }
    }
  }
  return found;
}

function zoteroRoots(env: NodeJS.ProcessEnv, platform: NodeJS.Platform, home: string): string[] {
  if (platform === 'darwin') return [join(home, 'Library', 'Application Support', 'Zotero')];
  if (platform === 'win32') {
    const appData = env.APPDATA || join(home, 'AppData', 'Roaming');
    return [join(appData, 'Zotero', 'Zotero')];
  }
  return [join(env.XDG_DATA_HOME || join(home, '.zotero'), 'zotero'), join(home, '.zotero', 'zotero')];
}

function listProfiles(root: string): Array<{ dir: string }> {
  const text = readText(join(root, 'profiles.ini'));
  const profiles: Array<Record<string, string>> = [];
  let current: Record<string, string> | undefined;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith('[')) {
      if (current?.Path) profiles.push(current);
      current = line.startsWith('[Profile') ? {} : undefined;
      continue;
    }
    if (!current || !line.includes('=')) continue;
    const eq = line.indexOf('=');
    current[line.slice(0, eq)] = line.slice(eq + 1);
  }
  if (current?.Path) profiles.push(current);
  return profiles.map((profile) => {
    const relative = profile.IsRelative !== '0';
    const path = profile.Path ?? '';
    return { dir: relative ? resolve(root, path) : path };
  }).filter((profile) => profile.dir);
}

function profileHit(dir: string): ProfileHit {
  const text = `${readText(join(dir, 'prefs.js'))}\n${readText(join(dir, 'user.js'))}`;
  const useCustom = lastZoteroPref(text, 'extensions.zotero.useDataDir');
  const dataDir = lastZoteroPref(text, 'extensions.zotero.dataDir');
  const base = lastZoteroPref(text, 'extensions.zotero.baseAttachmentPath');
  const basePath = typeof base === 'string' && base ? base : undefined;
  const custom = useCustom === false ? undefined : (typeof dataDir === 'string' ? dataDir : undefined);
  const locked = existsSync(join(dir, '.parentlock')) || existsSync(join(dir, 'parent.lock'));
  return { dir, locked, dataDir: custom, base: basePath };
}

/** `file:///…/storage/<KEY>/paper.pdf` → the directory that contains `storage`. */
export function dataDirFromFileLocation(location: string, attachmentKey: string): string | undefined {
  let raw = location.trim();
  if (!/^file:/i.test(raw)) return undefined;
  raw = raw.replace(/^file:\/\/localhost/i, '').replace(/^file:\/\//i, '');
  try {
    raw = decodeURIComponent(raw);
  } catch {
    return undefined;
  }
  if (/^\/[A-Za-z]:\//.test(raw)) raw = raw.slice(1);
  const norm = raw.replace(/\\/g, '/');
  const marker = `/storage/${attachmentKey}/`;
  const at = norm.indexOf(marker);
  if (at <= 0) return undefined;
  const dir = norm.slice(0, at);
  if (!(isAbsolute(dir) || /^[A-Za-z]:\//.test(dir))) return undefined;
  return normalize(dir);
}

async function dataDirFromLocalApi(fetchImpl: typeof fetch, port: number): Promise<string | undefined> {
  const root = `http://127.0.0.1:${port}/api/users/0`;
  let items: any[] = [];
  try {
    const response = await fetchImpl(`${root}/items?itemType=attachment&limit=8`, { signal: AbortSignal.timeout(800) });
    if (!response.ok) return undefined;
    const body = await response.json() as unknown;
    items = Array.isArray(body) ? body : [];
  } catch {
    return undefined;
  }
  for (const item of items) {
    const data = item?.data ?? {};
    const key = String(item?.key ?? data.key ?? '');
    if (!/^[A-Z0-9]{8}$/.test(key)) continue;
    if (!['imported_file', 'imported_url'].includes(String(data.linkMode ?? ''))) continue;
    if (!String(data.contentType ?? '').toLowerCase().startsWith('application/pdf')) continue;
    try {
      const file = await fetchImpl(`${root}/items/${key}/file`, { redirect: 'manual', signal: AbortSignal.timeout(800) });
      const dir = dataDirFromFileLocation(file.headers.get('location') ?? '', key);
      if (hasLibrary(dir)) return dir;
    } catch {
      // Try the next attachment.
    }
  }
  return undefined;
}

function fromProfile(hit: ProfileHit): DetectedZoteroDataDir | undefined {
  if (hasLibrary(hit.dataDir)) {
    return { zotero_data_dir: hit.dataDir, linked_attachment_base_dir: hit.base, source: 'prefs' };
  }
  if (hasLibrary(hit.dir)) {
    return { zotero_data_dir: hit.dir, linked_attachment_base_dir: hit.base, source: 'prefs' };
  }
  return undefined;
}

/**
 * Find the Zotero data directory when the caller did not pass one.
 * Order: ZOTERO_DATA_DIR, the running local API's stored-file path, the
 * locked profile's prefs, any other profile, then ~/Zotero.
 */
export async function detectZoteroDataDir(options: DetectZoteroDataDirOptions = {}): Promise<DetectedZoteroDataDir | undefined> {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const home = options.home ?? homedir();
  const port = options.port ?? Number(env.ZOTERO_LOCAL_PORT || 23119);
  const cacheable = !options.fetchImpl && !options.roots && options.probeLocalApi !== false
    && options.home === undefined && options.env === undefined && options.platform === undefined;
  const cacheKey = `${env.ZOTERO_DATA_DIR ?? ''}|${home}|${port}`;
  if (cacheable && cache && cache.key === cacheKey && Date.now() - cache.at < 30_000) return cache.value;

  const detected = await detectUncached({ ...options, env, platform, home, port });
  if (cacheable) cache = { key: cacheKey, at: Date.now(), value: detected };
  return detected;
}

async function detectUncached(options: DetectZoteroDataDirOptions & {
  env: NodeJS.ProcessEnv; platform: NodeJS.Platform; home: string; port: number;
}): Promise<DetectedZoteroDataDir | undefined> {
  const fromEnv = options.env.ZOTERO_DATA_DIR?.trim();
  if (hasLibrary(fromEnv)) return { zotero_data_dir: fromEnv, source: 'env' };

  if (options.probeLocalApi !== false) {
    const fromApi = await dataDirFromLocalApi(options.fetchImpl ?? globalThis.fetch, options.port);
    if (fromApi) return { zotero_data_dir: fromApi, source: 'local-api' };
  }

  const roots = options.roots ?? zoteroRoots(options.env, options.platform, options.home);
  const profiles = roots.flatMap((root) => listProfiles(root).map((profile) => profileHit(profile.dir)));
  profiles.sort((left, right) => Number(right.locked) - Number(left.locked));
  for (const profile of profiles) {
    const found = fromProfile(profile);
    if (found) return found;
  }

  const fallback = join(options.home, 'Zotero');
  if (hasLibrary(fallback)) return { zotero_data_dir: fallback, source: 'default' };
  return undefined;
}
