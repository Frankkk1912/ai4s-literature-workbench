import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { applyArtifactNote } from '../../src/features/artifact-notes/apply.js';

let dataDir: string;
beforeEach(async () => { dataDir = await mkdtemp(join(tmpdir(), 'ai4s-artifact-')); });
afterEach(async () => { await rm(dataDir, { recursive: true, force: true }); });

describe('zotero artifact notes (#23)', () => {
  it('dry-runs a preview with plan_hash and writes nothing until apply', async () => {
    const writeItems = vi.fn(async () => ({
      successful: [{ index: 0, key: 'NOTEKEY1', version: 9 }],
      unchanged: [],
      failed: [],
      newLibraryVersion: 9,
    }));
    const ctx = { config: { dataDir }, web: { canWrite: true, writeItems } } as any;
    const library = { type: 'user' as const, id: 1 };
    const args = {
      collection_key: 'COLLKEY1',
      tag_suffix: 'CitationAudit',
      title: 'Citation audit',
      html: '<p>All clear.</p>',
    };
    const preview = await applyArtifactNote(ctx, library, args);
    expect(preview).toMatchObject({
      dry_run: true, status: 'preview', tag: 'AI4S:Artifact:CitationAudit', title: 'Citation audit',
    });
    expect(preview.plan_hash).toMatch(/^sha256:[0-9a-f]{64}$/u);
    expect(writeItems).not.toHaveBeenCalled();

    await expect(applyArtifactNote(ctx, library, { ...args, confirm_plan_hash: preview.plan_hash }))
      .rejects.toThrow(/dry_run is still true/u);

    const created = await applyArtifactNote(ctx, library, {
      ...args, dry_run: false, confirm_plan_hash: preview.plan_hash,
    });
    expect(created).toMatchObject({
      dry_run: false, status: 'created', note_key: 'NOTEKEY1', zotero_version: 9,
      tag: 'AI4S:Artifact:CitationAudit',
    });
    expect(writeItems).toHaveBeenCalledTimes(1);
    expect(writeItems.mock.calls[0]![1][0]).toMatchObject({
      itemType: 'note',
      tags: [{ tag: 'AI4S:Artifact:CitationAudit' }],
      collections: ['COLLKEY1'],
    });

    await expect(applyArtifactNote(ctx, library, {
      ...args, dry_run: false, confirm_plan_hash: preview.plan_hash, html: '<p>Changed</p>',
    })).rejects.toThrow(/confirm_plan_hash does not match/u);
  });
});
