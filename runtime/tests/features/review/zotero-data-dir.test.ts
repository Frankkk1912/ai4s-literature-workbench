import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, normalize } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { localOptions } from '../../../src/features/review/corpus.js';
import {
  clearZoteroDataDirCache,
  dataDirFromFileLocation,
  detectZoteroDataDir,
  lastZoteroPref,
} from '../../../src/features/review/zotero-data-dir.js';
import { reviewMock } from './helpers.js';

const dirs: string[] = [];
afterEach(async () => {
  clearZoteroDataDirCache();
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function library(path: string): Promise<void> {
  await mkdir(path, { recursive: true });
  await writeFile(join(path, 'zotero.sqlite'), '');
}

describe('Zotero data directory detection', () => {
  it('reads the last pref, so user.js overrides prefs.js', () => {
    const text = [
      'user_pref("extensions.zotero.dataDir", "/old");',
      'user_pref("extensions.zotero.dataDir", "/new");',
      'user_pref("extensions.zotero.useDataDir", false);',
      'user_pref("extensions.zotero.useDataDir", true);',
    ].join('\n');
    expect(lastZoteroPref(text, 'extensions.zotero.dataDir')).toBe('/new');
    expect(lastZoteroPref(text, 'extensions.zotero.useDataDir')).toBe(true);
  });

  it('turns a local API file redirect into the data directory', () => {
    if (process.platform === 'win32') {
      expect(dataDirFromFileLocation('file:///C:/Users/me/Zotero/storage/ABCD1234/paper.pdf', 'ABCD1234')).toBe(normalize('C:/Users/me/Zotero'));
    } else {
      expect(dataDirFromFileLocation('file:///home/me/Zotero/storage/ABCD1234/paper.pdf', 'ABCD1234')).toBe('/home/me/Zotero');
      expect(dataDirFromFileLocation('file:///C:/Users/me/Zotero/storage/ABCD1234/paper.pdf', 'ABCD1234')).toBe('C:/Users/me/Zotero');
    }
    expect(dataDirFromFileLocation('file:///home/me/Zotero/storage/OTHERKEY1/paper.pdf', 'ABCD1234')).toBeUndefined();
  });

  it('prefers ZOTERO_DATA_DIR, then the local API, then a locked profile, then ~/Zotero', async () => {
    const home = await mkdtemp(join(tmpdir(), 'zotero-home-'));
    dirs.push(home);
    const custom = join(home, 'custom-data');
    const apiDir = join(home, 'api-data');
    const lockedData = join(home, 'locked-data');
    const otherData = join(home, 'other-data');
    const fallback = join(home, 'Zotero');
    await Promise.all([library(custom), library(apiDir), library(lockedData), library(otherData), library(fallback)]);
    const root = join(home, '.zotero', 'zotero');
    const lockedProfile = join(root, 'locked');
    const otherProfile = join(root, 'other');
    await mkdir(lockedProfile, { recursive: true });
    await mkdir(otherProfile, { recursive: true });
    await writeFile(join(root, 'profiles.ini'), [
      '[Profile0]',
      'Name=other',
      'IsRelative=1',
      'Path=other',
      '[Profile1]',
      'Name=locked',
      'IsRelative=1',
      'Path=locked',
    ].join('\n'));
    await writeFile(join(otherProfile, 'prefs.js'), `user_pref("extensions.zotero.dataDir", ${JSON.stringify(otherData)});\nuser_pref("extensions.zotero.useDataDir", true);\n`);
    await writeFile(join(lockedProfile, 'prefs.js'), `user_pref("extensions.zotero.dataDir", ${JSON.stringify(lockedData)});\nuser_pref("extensions.zotero.baseAttachmentPath", ${JSON.stringify(join(home, 'linked'))});\n`);
    await writeFile(join(lockedProfile, 'user.js'), 'user_pref("extensions.zotero.useDataDir", true);\n');
    await writeFile(join(lockedProfile, '.parentlock'), '');

    const common = { home, platform: 'linux' as const, roots: [root], env: {} };
    expect(await detectZoteroDataDir({ ...common, env: { ZOTERO_DATA_DIR: custom }, probeLocalApi: false })).toMatchObject({
      zotero_data_dir: custom, source: 'env',
    });
    const fetchImpl = (async (url: string | URL | Request) => {
      const href = String(url);
      if (href.includes('/items?')) {
        return new Response(JSON.stringify([{
          key: 'ABCD1234',
          data: { itemType: 'attachment', linkMode: 'imported_url', contentType: 'application/pdf' },
        }]), { status: 200 });
      }
      return new Response(null, { status: 302, headers: { location: `file://${apiDir}/storage/ABCD1234/paper.pdf` } });
    }) as typeof fetch;
    expect(await detectZoteroDataDir({ ...common, fetchImpl })).toMatchObject({ zotero_data_dir: apiDir, source: 'local-api' });
    expect(await detectZoteroDataDir({ ...common, probeLocalApi: false })).toMatchObject({
      zotero_data_dir: lockedData,
      linked_attachment_base_dir: join(home, 'linked'),
      source: 'prefs',
    });
    await rm(join(lockedProfile, '.parentlock'));
    await rm(join(lockedProfile, 'prefs.js'));
    await rm(join(lockedProfile, 'user.js'));
    await rm(join(otherProfile, 'prefs.js'));
    expect(await detectZoteroDataDir({ ...common, probeLocalApi: false })).toMatchObject({
      zotero_data_dir: fallback, source: 'default',
    });
  });

  it('localOptions uses the detected directory when the tool argument is omitted', async () => {
    const home = await mkdtemp(join(tmpdir(), 'zotero-local-opt-'));
    dirs.push(home);
    const data = join(home, 'library');
    await library(data);
    const previous = process.env.ZOTERO_DATA_DIR;
    process.env.ZOTERO_DATA_DIR = data;
    clearZoteroDataDirCache();
    try {
      const mock = reviewMock(home, { local: true });
      await expect(localOptions(mock.ctx, mock.library, {})).resolves.toMatchObject({ zotero_data_dir: data });
      await expect(localOptions(mock.ctx, { type: 'group', id: 9 }, {})).resolves.toBeUndefined();
    } finally {
      if (previous === undefined) delete process.env.ZOTERO_DATA_DIR;
      else process.env.ZOTERO_DATA_DIR = previous;
      clearZoteroDataDirCache();
    }
  });
});
