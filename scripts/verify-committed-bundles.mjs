#!/usr/bin/env node
// Fails when the committed marketplace bundles drift from what a fresh
// `npm run bundle` would produce. Rebuilds into a temp folder so the
// checked-out runtime/bundle and fulltext-runtime/bundle are left alone.
//
//   node scripts/verify-committed-bundles.mjs
//
// Requires `npm ci` in runtime/ and fulltext-runtime/ first (esbuild + pdfjs).
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BundleError, bundlePackage } from './bundle.mjs';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const packages = ['runtime', 'fulltext-runtime'];
const inActions = process.env.GITHUB_ACTIONS === 'true';

function fail(message) {
  process.stderr.write(`verify-committed-bundles: ${message}\n`);
  if (inActions) process.stdout.write(`::error title=Committed bundle drift::${message}\n`);
  process.exit(1);
}

function listFiles(root) {
  const out = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.isFile()) out.push(relative(root, path).split('\\').join('/'));
    }
  };
  walk(root);
  return out.sort();
}

function sha256(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

function compareTrees(committedRoot, freshRoot, label) {
  if (!existsSync(join(committedRoot, 'index.mjs'))) {
    fail(`missing committed ${label}/bundle/index.mjs. Run "npm run bundle" in ${label}/ and commit the result.`);
  }
  const committed = listFiles(committedRoot);
  const fresh = listFiles(freshRoot);
  const missing = fresh.filter((path) => !committed.includes(path));
  const extra = committed.filter((path) => !fresh.includes(path));
  const changed = [];
  for (const path of fresh) {
    if (!committed.includes(path)) continue;
    const left = join(committedRoot, path);
    const right = join(freshRoot, path);
    if (statSync(left).size !== statSync(right).size || sha256(left) !== sha256(right)) {
      changed.push(path);
    }
  }
  if (missing.length || extra.length || changed.length) {
    const lines = [`${label}/bundle drifts from a fresh rebuild.`];
    if (missing.length) lines.push(`  missing from commit: ${missing.join(', ')}`);
    if (extra.length) lines.push(`  unexpected in commit: ${extra.join(', ')}`);
    if (changed.length) lines.push(`  content differs: ${changed.join(', ')}`);
    lines.push(`  Fix: cd ${label} && npm run bundle, then commit ${label}/bundle.`);
    fail(lines.join('\n'));
  }
  process.stdout.write(`PASS  ${label}/bundle matches a fresh rebuild (${committed.length} files)\n`);
}

const work = mkdtempSync(join(tmpdir(), 'ai4s-committed-bundle-'));
try {
  for (const name of packages) {
    const packageDir = join(repoRoot, name);
    const freshOut = join(work, name, 'bundle');
    try {
      await bundlePackage(packageDir, { outDir: freshOut });
    } catch (error) {
      if (error instanceof BundleError) fail(error.message);
      throw error;
    }
    compareTrees(join(packageDir, 'bundle'), freshOut, name);
  }
} finally {
  rmSync(work, { recursive: true, force: true });
}

process.stdout.write('\nCommitted marketplace bundles match source.\n');
