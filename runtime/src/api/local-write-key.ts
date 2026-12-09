import { chmod, mkdir, open, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { defaultPrivateEnvFile } from '../lib/env-files.js';

const FILE_MODE = 0o600;

export interface StoredLocalWriteKey {
  serverId: string;
  key: string;
  appName: string;
}

/** Five minutes: long enough to find Zotero's dialog. Override with ZOTEUS_LOCAL_AUTHORIZE_TIMEOUT_MS. */
export const DEFAULT_AUTHORIZE_TIMEOUT_MS = 300_000;

export function defaultAuthorizeTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.ZOTEUS_LOCAL_AUTHORIZE_TIMEOUT_MS?.trim();
  if (!raw) return DEFAULT_AUTHORIZE_TIMEOUT_MS;
  if (!/^\d+$/.test(raw)) return DEFAULT_AUTHORIZE_TIMEOUT_MS;
  const value = Number(raw);
  if (value < 5_000 || value > 1_800_000) return DEFAULT_AUTHORIZE_TIMEOUT_MS;
  return value;
}

/** Mode-600 file next to the private Zotero env file. The key is never logged. */
export function defaultLocalWriteKeyFile(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  home = homedir(),
): string {
  return join(dirname(defaultPrivateEnvFile(env, platform, home)), 'zotero-local-write.json');
}

export async function readStoredLocalWriteKey(path: string): Promise<StoredLocalWriteKey | undefined> {
  try {
    const raw = JSON.parse(await readFile(path, 'utf8')) as Partial<StoredLocalWriteKey>;
    if (typeof raw.serverId === 'string' && raw.serverId
      && typeof raw.key === 'string' && raw.key.length > 0
      && typeof raw.appName === 'string') {
      return { serverId: raw.serverId, key: raw.key, appName: raw.appName };
    }
  } catch {
    // Missing or unreadable: treat as no saved permission.
  }
  return undefined;
}

export async function writeStoredLocalWriteKey(path: string, value: StoredLocalWriteKey): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.tmp-${process.pid}`;
  await writeFile(temporary, `${JSON.stringify({ serverId: value.serverId, appName: value.appName, key: value.key })}\n`, { mode: FILE_MODE });
  if (process.platform !== 'win32') await chmod(temporary, FILE_MODE);
  await rename(temporary, path);
  if (process.platform !== 'win32') await chmod(path, FILE_MODE);
}

export async function clearStoredLocalWriteKey(path: string): Promise<void> {
  await rm(path, { force: true });
}

function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

async function lockIsStale(lockPath: string, timeoutMs: number): Promise<boolean> {
  try {
    const info = await stat(lockPath);
    const age = Date.now() - info.mtimeMs;
    const raw = JSON.parse(await readFile(lockPath, 'utf8')) as { pid?: unknown; startedAt?: unknown };
    const pid = typeof raw.pid === 'number' ? raw.pid : 0;
    if (!pidAlive(pid)) return true;
    return age > timeoutMs + 15_000;
  } catch {
    return true;
  }
}

/**
 * Only one process may open Zotero's permission dialog. Others wait and then
 * reuse the key that process saved. A dead holder's lock is taken over.
 */
export async function withAuthorizeLock(
  lockPath: string,
  timeoutMs: number,
  run: () => Promise<void>,
  ready: () => Promise<boolean>,
): Promise<void> {
  await mkdir(dirname(lockPath), { recursive: true, mode: 0o700 });
  const started = Date.now();
  while (true) {
    if (await ready()) return;
    let handle: Awaited<ReturnType<typeof open>> | undefined;
    try {
      handle = await open(lockPath, 'wx', FILE_MODE);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      if (await lockIsStale(lockPath, timeoutMs)) {
        await rm(lockPath, { force: true }).catch(() => undefined);
        continue;
      }
      if (Date.now() - started > timeoutMs) {
        throw new Error('authorize-lock-timeout');
      }
      await new Promise((resolve) => setTimeout(resolve, 200));
      continue;
    }
    try {
      await handle.writeFile(JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }));
      await handle.close();
      handle = undefined;
      if (await ready()) return;
      await run();
      return;
    } finally {
      await handle?.close().catch(() => undefined);
      await rm(lockPath, { force: true }).catch(() => undefined);
    }
  }
}
