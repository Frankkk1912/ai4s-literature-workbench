#!/usr/bin/env node
// Simulates a marketplace / git-copy install: no npm install, no host build.
//
//   node scripts/verify-marketplace-install.mjs
//
// Steps:
//   1. `git archive` the current HEAD into a temp folder (tracked files only)
//   2. Read root mcp.json, expand ${CURSOR_PLUGIN_ROOT} the way Cursor does
//      (leave ${PLUGIN_ROOT} literal), start each server through that launcher
//   3. Confirm tools/list matches the workbench profile (46 + 6 tools)
//
// The MCP client SDK is loaded from this checkout's runtime/node_modules; the
// archived plugin tree never sees that folder.
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, parse, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawnCommand } from './spawn-command.mjs';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const inActions = process.env.GITHUB_ACTIONS === 'true';

const EXPECTED_RUNTIME_TOOLS = [
  'close_reading_annotations',
  'close_reading_get',
  'close_reading_import_notes',
  'close_reading_prepare',
  'close_reading_promote',
  'close_reading_submit',
  'close_reading_text',
  'install_search_helper',
  'open_setup',
  'review_corpus_build',
  'review_evidence_add',
  'review_evidence_list',
  'review_evidence_remove',
  'review_evidence_update',
  'review_export',
  'review_outline_check',
  'review_passages',
  'review_project_init',
  'review_verify_draft',
  'setup_status',
  'zotero_ai_summary_context',
  'zotero_apply_ai_summaries',
  'zotero_apply_artifact_note',
  'zotero_apply_citation_plan',
  'zotero_apply_close_reading_notes',
  'zotero_apply_dedupe_plan',
  'zotero_apply_fulltext_handoff',
  'zotero_apply_import_plan',
  'zotero_apply_metrics_plan',
  'zotero_apply_review_notes',
  'zotero_apply_semantic_tags',
  'zotero_backfill_metrics',
  'zotero_cleanup_auto_tags',
  'zotero_find_available_pdf',
  'zotero_find_duplicates',
  'zotero_fulltext_context',
  'zotero_get_fulltext',
  'zotero_get_item',
  'zotero_list_collections',
  'zotero_lookup_identifiers',
  'zotero_search_items',
  'zotero_semantic_tag_context',
  'zotero_semantic_tag_vocabulary',
  'zotero_sync_literature_project',
  'zotero_tag_manager',
  'zotero_whoami',
];
const EXPECTED_FULLTEXT_TOOLS = [
  'fulltext_access_status',
  'fulltext_capabilities',
  'fulltext_fetch_submit',
  'fulltext_job_cancel',
  'fulltext_job_status',
  'fulltext_session_open',
];

const failures = [];

function report(name, ok, detail = '') {
  process.stdout.write(`${ok ? 'PASS' : 'FAIL'}  ${name}\n`);
  if (!ok) {
    failures.push(name);
    if (detail) process.stdout.write(`${detail.replace(/^/gm, '      ')}\n`);
    if (inActions) process.stdout.write(`::error title=Marketplace install check failed::${name}\n`);
  }
}

function withTimeout(promise, ms, what) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`Timed out after ${ms / 1000}s: ${what}`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function assertSameList(actual, expected, what) {
  const a = [...actual].sort();
  if (JSON.stringify(a) !== JSON.stringify([...expected].sort())) {
    const missing = expected.filter((name) => !a.includes(name));
    const extra = a.filter((name) => !expected.includes(name));
    throw new Error(`${what}: expected ${expected.length} tools, got ${a.length}.\n  missing: ${missing.join(', ') || '(none)'}\n  unexpected: ${extra.join(', ') || '(none)'}`);
  }
}

function assertNoNodeModules(dir) {
  for (let current = dir; ; current = dirname(current)) {
    if (existsSync(join(current, 'node_modules'))) {
      throw new Error(`${current} has node_modules; this would not prove a no-install marketplace copy.`);
    }
    if (current === parse(current).root) return;
  }
}

function cleanEnv(extra = {}) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^(ZOTERO_|ZOTEUS_|LITERATURE_|PUBMED_|EASYSCHOLAR_|NODE_PATH$|NODE_OPTIONS$|CURSOR_PLUGIN_ROOT$)/.test(key)) {
      delete env[key];
    }
  }
  return { ...env, ...extra };
}

function collect(stream, limit = 8000) {
  const chunks = [];
  let size = 0;
  stream?.on('data', (chunk) => {
    chunks.push(chunk);
    size += chunk.length;
    while (size > limit && chunks.length > 1) size -= chunks.shift().length;
  });
  return () => Buffer.concat(chunks).toString('utf8').trim();
}

async function loadClient() {
  const sdk = join(repoRoot, 'runtime', 'node_modules', '@modelcontextprotocol', 'sdk', 'dist', 'esm', 'client');
  if (!existsSync(join(sdk, 'index.js'))) {
    throw new Error('Missing runtime/node_modules/@modelcontextprotocol/sdk. Run npm ci in runtime/ first (test driver only).');
  }
  const { Client } = await import(pathToFileURL(join(sdk, 'index.js')).href);
  const { StdioClientTransport } = await import(pathToFileURL(join(sdk, 'stdio.js')).href);
  return { Client, StdioClientTransport };
}

async function listTools({ Client, StdioClientTransport }, name, args, cwd, env) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args,
    cwd,
    env,
    stderr: 'pipe',
  });
  const stderrText = collect(transport.stderr);
  const client = new Client({ name: 'ai4s-marketplace-verify', version: '0.1.0' });
  try {
    await withTimeout(client.connect(transport), 60_000, `${name} to answer the MCP handshake`);
    const { tools } = await withTimeout(client.listTools(), 60_000, `${name} tools/list`);
    return tools.map((tool) => tool.name);
  } catch (error) {
    const log = stderrText();
    throw new Error(`${error instanceof Error ? error.message : error}${log ? `\nserver stderr:\n${log}` : ''}`);
  } finally {
    await client.close().catch(() => {});
  }
}

function expandCursor(value, pluginRoot) {
  return value.replaceAll('${CURSOR_PLUGIN_ROOT}', pluginRoot);
}

function bundleArg(args) {
  const relative = args.find((arg) => typeof arg === 'string' && /(^|\/)bundle\/index\.mjs$/.test(arg) && !arg.includes('${'));
  if (!relative) throw new Error(`mcp.json args do not name a committed bundle: ${JSON.stringify(args)}`);
  return relative;
}

const work = mkdtempSync(join(tmpdir(), 'ai4s-marketplace-install-'));
const pluginRoot = join(work, 'plugin');
const homeDir = join(work, 'home');
mkdirSync(pluginRoot, { recursive: true });
mkdirSync(homeDir, { recursive: true });

try {
  const archivePath = join(work, 'plugin.tar');
  const archive = spawnCommand('git', ['archive', '--format=tar', '-o', archivePath, 'HEAD'], {
    cwd: repoRoot,
    encoding: 'utf8',
  });
  if (archive.error || archive.status !== 0) {
    throw new Error(`git archive failed: ${archive.stderr || archive.error?.message || archive.status}`);
  }
  const extract = spawnCommand('tar', ['-xf', archivePath, '-C', pluginRoot], { encoding: 'utf8' });
  if (extract.error || extract.status !== 0) {
    throw new Error(`tar extract failed: ${extract.stderr || extract.error?.message || extract.status}`);
  }
  report('git archive of HEAD extracts into a temp plugin root', true);

  assertNoNodeModules(pluginRoot);
  report('extracted tree has no node_modules', true);

  for (const rel of [
    'mcp.json',
    'scripts/launch-plugin-mcp.mjs',
    'runtime/bundle/index.mjs',
    'fulltext-runtime/bundle/index.mjs',
    '.mcp.json',
    '.codebuddy-plugin/plugin.json',
  ]) {
    if (!existsSync(join(pluginRoot, rel))) throw new Error(`git archive is missing ${rel}`);
  }
  report('archive includes mcp manifests and committed bundles', true);

  const mcp = JSON.parse(readFileSync(join(pluginRoot, 'mcp.json'), 'utf8'));
  const project = JSON.parse(readFileSync(join(pluginRoot, '.mcp.json'), 'utf8'));
  const codebuddy = JSON.parse(readFileSync(join(pluginRoot, '.codebuddy-plugin', 'plugin.json'), 'utf8'));
  for (const [name, server] of Object.entries(mcp.mcpServers)) {
    const relativeEntry = bundleArg(server.args);
    const entry = join(pluginRoot, relativeEntry);
    const rawArgs = JSON.stringify(server.args);
    if (!rawArgs.includes('${CURSOR_PLUGIN_ROOT}') || !rawArgs.includes('${PLUGIN_ROOT}')) {
      throw new Error(`mcp.json ${name} must keep both \${CURSOR_PLUGIN_ROOT} and \${PLUGIN_ROOT}`);
    }
    if (!existsSync(entry)) throw new Error(`mcp.json ${name} entry missing after archive: ${entry}`);
    const projectEntry = project.mcpServers[name]?.args?.[0];
    if (projectEntry !== `./${name === 'ai4s-literature-zotero' ? 'runtime' : 'fulltext-runtime'}/bundle/index.mjs`) {
      throw new Error(`.mcp.json ${name} is not the relative twin of mcp.json (${projectEntry})`);
    }
    const buddyArg = codebuddy.mcpServers[name]?.args?.[0];
    if (!String(buddyArg).endsWith('/bundle/index.mjs')) {
      throw new Error(`.codebuddy-plugin/plugin.json ${name} still points away from bundles: ${buddyArg}`);
    }
  }
  report('Cursor, Codex (.mcp.json), and CodeBuddy manifests agree on bundle entries', true);

  const driver = await loadClient();
  const zotero = mcp.mcpServers['ai4s-literature-zotero'];
  const fulltext = mcp.mcpServers['ai4s-literature-fulltext'];

  try {
    const tools = await listTools(
      driver,
      'ai4s-literature-zotero',
      zotero.args.map((arg) => expandCursor(arg, pluginRoot)),
      pluginRoot,
      cleanEnv({
        HOME: homeDir,
        USERPROFILE: homeDir,
        LOCALAPPDATA: join(homeDir, 'AppData', 'Local'),
        APPDATA: join(homeDir, 'AppData', 'Roaming'),
        XDG_CONFIG_HOME: join(homeDir, '.config'),
        CURSOR_PLUGIN_ROOT: pluginRoot,
        ...(zotero.env || {}),
        // Workbench profile is required for the expected 46-tool list.
        LITERATURE_ZOTERO_MCP_TOOL_PROFILE: 'workbench',
        ZOTEUS_LOCAL: 'off',
        ZOTEUS_EMBEDDINGS: 'off',
      }),
    );
    assertSameList(tools, EXPECTED_RUNTIME_TOOLS, 'marketplace zotero server');
    report(`ai4s-literature-zotero tools/list returns ${EXPECTED_RUNTIME_TOOLS.length} workbench tools`, true);
    process.stdout.write(`      tools: ${tools.sort().join(', ')}\n`);
  } catch (error) {
    report('ai4s-literature-zotero tools/list returns 46 workbench tools', false, error instanceof Error ? error.message : String(error));
  }

  try {
    const privateRoot = join(work, 'fulltext-data');
    mkdirSync(privateRoot, { recursive: true });
    const tools = await listTools(
      driver,
      'ai4s-literature-fulltext',
      fulltext.args.map((arg) => expandCursor(arg, pluginRoot)),
      pluginRoot,
      cleanEnv({
        HOME: homeDir,
        USERPROFILE: homeDir,
        LOCALAPPDATA: join(homeDir, 'AppData', 'Local'),
        APPDATA: join(homeDir, 'AppData', 'Roaming'),
        XDG_CONFIG_HOME: join(homeDir, '.config'),
        CURSOR_PLUGIN_ROOT: pluginRoot,
        LITERATURE_FULLTEXT_DATA_DIR: join(privateRoot, 'data'),
        LITERATURE_FULLTEXT_EXCHANGE_ROOT: join(privateRoot, 'exchange'),
      }),
    );
    assertSameList(tools, EXPECTED_FULLTEXT_TOOLS, 'marketplace fulltext server');
    report(`ai4s-literature-fulltext tools/list returns ${EXPECTED_FULLTEXT_TOOLS.length} tools`, true);
    process.stdout.write(`      tools: ${tools.sort().join(', ')}\n`);
  } catch (error) {
    report('ai4s-literature-fulltext tools/list returns 6 tools', false, error instanceof Error ? error.message : String(error));
  }
} catch (error) {
  report('set-up', false, error instanceof Error ? error.message : String(error));
} finally {
  rmSync(work, { recursive: true, force: true });
}

if (failures.length > 0) {
  process.stdout.write(`\n${failures.length} marketplace install check(s) failed.\n`);
  process.exit(1);
}
process.stdout.write('\nMarketplace install simulation passed.\n');
