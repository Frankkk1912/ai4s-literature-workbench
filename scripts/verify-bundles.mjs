#!/usr/bin/env node
// Verifies the prebuilt single-file bundles the way an end user runs them: copied into a
// folder with no node_modules anywhere above it. Run `npm run bundle` in runtime/ and
// fulltext-runtime/ first.
//
//   node scripts/verify-bundles.mjs [--plugin-dir <folder>]
//
// With --plugin-dir, checks the bundles inside an already-extracted plugin archive
// instead of copying them from this repository (scripts/verify-release.mjs does this).
//
// Checks, in order (each prints PASS or FAIL, and the child process's stderr on FAIL):
//   1. runtime bundle over stdio lists exactly the 46 workbench tools
//   2. runtime bundle with --http serves the onboarding page (GET /admin/onboarding)
//   3. setup_status answers in plain words and returns no key; open_setup starts a page that
//      refuses a wrong code, takes the right one, and offers the keys that were asked for
//   4. `--setup --check` (what the double-click launchers run) prints the page address and exits 0
//   5. fulltext bundle over stdio lists exactly its 6 tools and answers two status calls
//   6. pdfjs parses PDFs from inside a bundle, including a Chinese CID fixture, and
//      each shipped bundle contains the pdfjs worker and the required data assets
//
// The MCP client comes from runtime/node_modules because it is only the test driver; the
// servers under test never see that folder.
import { spawn } from 'node:child_process';
import { appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, parse, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { buildBundle } from './bundle.mjs';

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
const results = [];

function report(name, ok, detail = '') {
  results.push({ name, ok, detail });
  process.stdout.write(`${ok ? 'PASS' : 'FAIL'}  ${name}\n`);
  if (!ok) {
    failures.push(name);
    if (detail) process.stdout.write(`${detail.replace(/^/gm, '      ')}\n`);
    if (inActions) process.stdout.write(`::error title=Bundle check failed::${name}\n`);
  }
}

async function check(name, run) {
  try {
    await run();
    report(name, true);
  } catch (error) {
    report(name, false, error instanceof Error ? error.message : String(error));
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

// --- A folder shaped like the release archive, with no node_modules above it. ---

const pluginFlag = process.argv.indexOf('--plugin-dir');
const givenPluginDir = pluginFlag === -1 ? undefined : process.argv[pluginFlag + 1];
if (pluginFlag !== -1 && !givenPluginDir) {
  process.stderr.write('verify-bundles: --plugin-dir needs a folder.\n');
  process.exit(1);
}

const work = mkdtempSync(join(tmpdir(), 'ai4s-bundle-verify-'));
const pluginDir = givenPluginDir ? resolve(givenPluginDir) : join(work, 'plugin');
const homeDir = join(work, 'home');
mkdirSync(homeDir, { recursive: true });

function assertNoNodeModulesAbove(dir) {
  for (let current = dir; ; current = dirname(current)) {
    if (existsSync(join(current, 'node_modules'))) {
      throw new Error(`${current} has a node_modules folder, so this run would not prove the bundles are self-contained.`);
    }
    if (current === parse(current).root) return;
  }
}

function stage() {
  if (givenPluginDir) {
    for (const name of ['runtime', 'fulltext-runtime']) {
      if (!existsSync(join(pluginDir, name, 'bundle', 'index.mjs'))) throw new Error(`${pluginDir} has no ${name}/bundle/index.mjs.`);
    }
    assertNoNodeModulesAbove(pluginDir);
    return;
  }
  for (const name of ['runtime', 'fulltext-runtime']) {
    const source = join(repoRoot, name, 'bundle');
    if (!existsSync(join(source, 'index.mjs'))) {
      throw new Error(`Missing ${name}/bundle/index.mjs. Run "npm run bundle" in ${name}/ first.`);
    }
    cpSync(source, join(pluginDir, name, 'bundle'), { recursive: true });
  }
  cpSync(join(repoRoot, 'bundle-manifest.json'), join(pluginDir, 'bundle-manifest.json'));
  assertNoNodeModulesAbove(pluginDir);
}

// Developer configuration and keys must not leak into the run.
function cleanEnv(extra = {}) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^(ZOTERO_|ZOTEUS_|LITERATURE_|PUBMED_|EASYSCHOLAR_|NODE_PATH$|NODE_OPTIONS$)/.test(key)) delete env[key];
  }
  return {
    ...env,
    HOME: homeDir,
    USERPROFILE: homeDir,
    LOCALAPPDATA: join(homeDir, 'AppData', 'Local'),
    APPDATA: join(homeDir, 'AppData', 'Roaming'),
    XDG_CONFIG_HOME: join(homeDir, '.config'),
    ...extra,
  };
}

// Collects a child's stderr so a failure can show why it died.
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
  const { Client } = await import(pathToFileURL(join(sdk, 'index.js')).href);
  const { StdioClientTransport } = await import(pathToFileURL(join(sdk, 'stdio.js')).href);
  return { Client, StdioClientTransport };
}

async function withStdioClient({ Client, StdioClientTransport }, name, entry, env, use) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [entry],
    cwd: pluginDir,
    env,
    stderr: 'pipe',
  });
  const stderrText = collect(transport.stderr);
  const client = new Client({ name: 'ai4s-bundle-verify', version: '0.1.0' });
  try {
    await withTimeout(client.connect(transport), 60_000, `${name} to answer the MCP handshake`);
    return await withTimeout(use(client), 60_000, `${name} to answer`);
  } catch (error) {
    const log = stderrText();
    throw new Error(`${error instanceof Error ? error.message : error}${log ? `\nserver stderr:\n${log}` : ''}`);
  } finally {
    await client.close().catch(() => {});
  }
}

function freePort() {
  return new Promise((resolvePort, reject) => {
    const probe = createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => resolvePort(port));
    });
  });
}

async function waitForHealth(base, child, stderrText) {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`Server exited with code ${child.exitCode} before it was ready.\nserver stderr:\n${stderrText()}`);
    try {
      const response = await fetch(`${base}/healthz`, { signal: AbortSignal.timeout(2000) });
      if (response.ok) return;
    } catch {
      // not listening yet
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`Server did not answer /healthz within 30s.\nserver stderr:\n${stderrText()}`);
}

async function stop(child) {
  if (child.exitCode !== null) return;
  const exited = new Promise((r) => child.once('exit', r));
  child.kill();
  await Promise.race([exited, new Promise((r) => setTimeout(r, 5000))]);
}

async function verifyHttp() {
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, [join(pluginDir, 'runtime', 'bundle', 'index.mjs'), '--http', '--port', String(port), '--host', '127.0.0.1'], {
    cwd: pluginDir,
    env: cleanEnv({ LITERATURE_ZOTERO_MCP_TOOL_PROFILE: 'workbench', ZOTEUS_LOCAL: 'off', ZOTEUS_EMBEDDINGS: 'off' }),
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  const stderrText = collect(child.stderr);
  try {
    await waitForHealth(base, child, stderrText);
    // The bare prefix redirects to the trailing-slash page; fetch follows it.
    const page = await fetch(`${base}/admin/onboarding`, { signal: AbortSignal.timeout(10_000) });
    const body = await page.text();
    if (page.status !== 200) throw new Error(`GET /admin/onboarding returned ${page.status}.\nserver stderr:\n${stderrText()}`);
    if (!/<html/i.test(body)) throw new Error('GET /admin/onboarding returned 200 but the body is not the setup page.');
    for (const asset of ['app.js', 'styles.css']) {
      const response = await fetch(`${base}/admin/onboarding/${asset}`, { signal: AbortSignal.timeout(10_000) });
      if (response.status !== 200) throw new Error(`GET /admin/onboarding/${asset} returned ${response.status}; the page assets are not next to the bundle.`);
    }
  } finally {
    await stop(child);
  }
}

// Words that belong to the build, not to the user's world. Status text must not use them.
const INTERNAL_WORDS = /\b(MCP|runtime|bundle|dist|node_modules|onboard\.mjs|bootstrap|stdio|npm|esbuild)\b/i;

function toolBody(result) {
  if (result.isError) throw new Error(`The tool returned an error: ${JSON.stringify(result.content)}`);
  return result.structuredContent ?? JSON.parse(result.content.find((c) => c.type === 'text' && c.text.trim().startsWith('{')).text);
}

// setup_status: three groups, both languages, plain words, and no key value anywhere.
async function verifySetupStatus(driver, entry) {
  const planted = 'pubmed-planted-secret-0123456789abcdef';
  await withStdioClient(driver, 'runtime bundle (setup_status)', entry,
    cleanEnv({ LITERATURE_ZOTERO_MCP_TOOL_PROFILE: 'workbench', ZOTEUS_LOCAL: 'off', ZOTEUS_EMBEDDINGS: 'off', PUBMED_API_KEY: planted, AI4S_NO_BROWSER: '1' }),
    async (client) => {
      const raw = await client.callTool({ name: 'setup_status', arguments: { language: 'en', wanted: ['zotero_save'] } });
      const body = toolBody(raw);
      for (const group of ['works_now', 'needs_you', 'optional']) {
        if (!Array.isArray(body[group])) throw new Error(`setup_status has no "${group}" list.`);
      }
      if (!/Works now/.test(body.rendered.en) || !/现在可用/.test(body.rendered.zh)) {
        throw new Error(`setup_status did not render both languages:\n${JSON.stringify(body.rendered)}`);
      }
      if (!body.needs_you.some((item) => item.id === 'zotero_save')) {
        throw new Error('A capability the user asked for (zotero_save) is not listed under needs_you.');
      }
      if (!body.works_now.some((item) => item.id === 'pubmed_key')) {
        throw new Error('A PubMed key given through the environment is not reported as set.');
      }
      for (const lang of ['zh', 'en']) {
        if (INTERNAL_WORDS.test(body.rendered[lang])) throw new Error(`setup_status uses a build word in ${lang}: ${body.rendered[lang]}`);
      }
      // The skills replace `uv run` with this. Whether a uv is on the runner varies, so check
      // the shape: a command when ready, and an install offer when not.
      const helper = body.search_helper;
      if (typeof helper?.ready !== 'boolean') throw new Error('setup_status does not report search_helper.ready.');
      if (helper.ready && (typeof helper.run?.posix !== 'string' || typeof helper.run?.powershell !== 'string')) {
        throw new Error(`setup_status reports the helper ready but gives no command: ${JSON.stringify(helper)}`);
      }
      const search = [...body.works_now, ...body.needs_you].find((item) => item.id === 'search');
      if (!helper.ready && search?.action?.type !== 'install_helper') {
        throw new Error(`With no helper, search should offer install_helper: ${JSON.stringify(search)}`);
      }
      if (JSON.stringify(raw).includes(planted)) throw new Error('setup_status returned the value of a key.');
    });
}

async function verifyOpenSetup(driver, entry) {
  await withStdioClient(driver, 'runtime bundle (open_setup)', entry,
    cleanEnv({ LITERATURE_ZOTERO_MCP_TOOL_PROFILE: 'workbench', ZOTEUS_LOCAL: 'off', ZOTEUS_EMBEDDINGS: 'off', AI4S_NO_BROWSER: '1' }),
    async (client) => {
      const raw = await client.callTool({ name: 'open_setup', arguments: { keys: ['zotero', 'pubmed'], language: 'en' } });
      const body = toolBody(raw);
      // No browser can be opened here, so the typed code is the way in and must be offered.
      if (body.opened !== false || typeof body.fallback_code !== 'string') {
        throw new Error(`Expected opened=false with a fallback code, got ${JSON.stringify(raw.structuredContent)}`);
      }
      if (String(body.url).includes('#') || String(body.url).includes(body.fallback_code)) {
        throw new Error('The returned address carries the code.');
      }
      const base = String(body.url).replace(/\/$/, '');
      const page = await fetch(`${base}/`, { signal: AbortSignal.timeout(10_000) });
      if (page.status !== 200 || !/<html/i.test(await page.text())) throw new Error(`The setup page did not load (${page.status}).`);
      const pairCookie = page.headers.getSetCookie().map((c) => c.split(';')[0]).find((c) => c.startsWith('ai4s_onboarding_pair_csrf='));
      const csrf = decodeURIComponent(pairCookie.split('=').slice(1).join('='));
      const origin = new URL(base).origin;
      const redeem = (code) => fetch(`${base}/api/pair`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: pairCookie, 'x-csrf-token': csrf, origin },
        body: JSON.stringify({ code }),
        signal: AbortSignal.timeout(10_000),
      });
      if ((await fetch(`${base}/api/status`)).status !== 401) throw new Error('The page serves its status before anyone has paired.');
      // Negative control: a wrong code must be refused, or the right one proves nothing.
      if ((await redeem('not-the-code')).status === 200) throw new Error('A wrong pairing code was accepted.');
      const paired = await redeem(body.fallback_code);
      if (paired.status !== 200) throw new Error(`The pairing code from open_setup was refused (${paired.status}).`);
      const session = paired.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');
      const status = await fetch(`${base}/api/status`, { headers: { cookie: session }, signal: AbortSignal.timeout(10_000) });
      const info = await status.json();
      if (JSON.stringify(info.requested_providers) !== JSON.stringify(['zotero', 'pubmed']) || info.ui_language !== 'en') {
        throw new Error(`The page was not told which keys to offer: ${JSON.stringify({ r: info.requested_providers, l: info.ui_language })}`);
      }
    });
}

// What the double-click launchers run. --check prints the address and exits at once.
async function verifySetupFlag(entry) {
  const child = spawn(process.execPath, [entry, '--setup', '--check'], {
    cwd: pluginDir,
    env: cleanEnv({ AI4S_NO_BROWSER: '1' }),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const stdoutText = collect(child.stdout);
  const stderrText = collect(child.stderr);
  const code = await withTimeout(new Promise((r) => child.once('exit', r)), 30_000, '--setup --check to exit');
  const out = stdoutText();
  if (code !== 0) throw new Error(`--setup --check exited with code ${code}.\nstdout: ${out}\nstderr: ${stderrText()}`);
  if (!/http:\/\/127\.0\.0\.1:\d+\/admin\/onboarding\//.test(out)) throw new Error(`--setup --check did not print the page address:\n${out}`);
}

// Builds a tiny entry point with the shipped bundle options, then runs it where there is
// no node_modules. This is how pdfjs breaks in a bundle: it loads its worker by path.
async function verifyPdfProbe(packageName, expectText, ...args) {
  const probeDir = join(work, 'probes', packageName);
  const outfile = join(probeDir, 'index.mjs');
  for (const name of ['cmaps', 'standard_fonts']) {
    cpSync(join(pluginDir, packageName, 'bundle', name), join(probeDir, name), { recursive: true });
  }
  await buildBundle({
    packageDir: join(repoRoot, packageName),
    entry: join(repoRoot, packageName, 'tests', 'bundle-probe.ts'),
    outfile,
  });
  const child = spawn(process.execPath, [outfile, ...args], { cwd: pluginDir, env: cleanEnv(), stdio: ['ignore', 'pipe', 'pipe'] });
  const stdoutText = collect(child.stdout);
  const stderrText = collect(child.stderr);
  const code = await withTimeout(new Promise((r) => child.once('exit', r)), 60_000, `${packageName} PDF probe`);
  const line = stdoutText().split(/\r?\n/).find((l) => l.startsWith('PROBE_RESULT '));
  if (code !== 0 || !line) throw new Error(`PDF probe exited with code ${code}.\nstdout: ${stdoutText()}\nstderr: ${stderrText()}`);
  const result = JSON.parse(line.slice('PROBE_RESULT '.length));
  if (result.pageCount !== 1 || !expectText(result)) {
    throw new Error(`The PDF was not parsed from the bundle: ${JSON.stringify(result)}\nstderr: ${stderrText()}`);
  }
}

try {
  stage();
  const driver = await loadClient();
  const runtimeEntry = join(pluginDir, 'runtime', 'bundle', 'index.mjs');
  const fulltextEntry = join(pluginDir, 'fulltext-runtime', 'bundle', 'index.mjs');

  await check('runtime bundle starts over stdio and lists its 46 workbench tools', () =>
    withStdioClient(driver, 'runtime bundle', runtimeEntry,
      cleanEnv({ LITERATURE_ZOTERO_MCP_TOOL_PROFILE: 'workbench', ZOTEUS_LOCAL: 'off', ZOTEUS_EMBEDDINGS: 'off' }),
      async (client) => {
        const { tools } = await client.listTools();
        assertSameList(tools.map((tool) => tool.name), EXPECTED_RUNTIME_TOOLS, 'runtime bundle');
      }));

  await check('runtime bundle with --http serves GET /admin/onboarding', verifyHttp);
  await check('setup_status reports capabilities in plain words and returns no key', () => verifySetupStatus(driver, runtimeEntry));
  await check('open_setup starts a page that takes only the right code and offers the asked-for keys', () => verifyOpenSetup(driver, runtimeEntry));
  await check('--setup --check prints the page address and exits (the double-click launchers)', () => verifySetupFlag(runtimeEntry));

  await check('fulltext bundle starts over stdio and lists its 6 tools', () => {
    const privateRoot = join(work, 'fulltext');
    return withStdioClient(driver, 'fulltext bundle', fulltextEntry,
      cleanEnv({
        LITERATURE_FULLTEXT_DATA_DIR: join(privateRoot, 'data'),
        LITERATURE_FULLTEXT_EXCHANGE_ROOT: join(privateRoot, 'exchange'),
      }),
      async (client) => {
        const { tools } = await client.listTools();
        assertSameList(tools.map((tool) => tool.name), EXPECTED_FULLTEXT_TOOLS, 'fulltext bundle');
        for (const name of ['fulltext_capabilities', 'fulltext_access_status']) {
          const result = await client.callTool({ name, arguments: {} });
          if (result.isError) throw new Error(`${name} returned an error.`);
        }
      });
  });

  await check('shipped bundles contain the pdfjs worker, CMaps, and standard fonts', () => {
    for (const entry of [runtimeEntry, fulltextEntry]) {
      const text = readFileSync(entry, 'utf8');
      if (!text.includes('WorkerMessageHandler') || !text.includes('pdfjsWorker')) {
        throw new Error(`${entry} does not embed the pdfjs worker, so PDF parsing would fail.`);
      }
      for (const asset of ['cmaps/UniGB-UCS2-H.bcmap', 'cmaps/Adobe-GB1-UCS2.bcmap', 'standard_fonts/FoxitSerif.pfb']) {
        const file = join(dirname(entry), asset);
        if (!existsSync(file)) throw new Error(`Missing pdfjs asset: ${file}`);
      }
    }
  });
  await check('fulltext bundle options parse a PDF with pdfjs', () =>
    verifyPdfProbe('fulltext-runtime', (r) => r.titleMatch === true));
  await check('runtime bundle options extract Latin and Chinese CID PDF pages with pdfjs', () =>
    verifyPdfProbe('runtime', (r) => r.text?.includes('Hello') && r.cidPages?.length === 3
      && r.cidPages[0].includes('本研究采用纸质模型记录心力衰竭随访表的填写过程。')
      && r.cidPages[2].includes('结果显示，统一表头后两组的缺项计数均下降。'),
    join(repoRoot, 'runtime', 'tests', 'fixtures', 'review', 'zh-cid.pdf')));
} catch (error) {
  report('set-up', false, error instanceof Error ? error.message : String(error));
} finally {
  rmSync(work, { recursive: true, force: true });
}

// On GitHub Actions, put the result on the run's summary page so a Windows failure can be
// read without opening the log.
if (process.env.GITHUB_STEP_SUMMARY) {
  const lines = [`### Bundle checks (${process.platform}, Node ${process.versions.node})`, '', '| Result | Check |', '| --- | --- |'];
  for (const { name, ok } of results) lines.push(`| ${ok ? 'PASS' : '**FAIL**'} | ${name} |`);
  for (const { name, ok, detail } of results) {
    if (!ok && detail) lines.push('', `<details open><summary>${name}</summary>`, '', '```text', detail, '```', '', '</details>');
  }
  try {
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${lines.join('\n')}\n`);
  } catch {
    // The summary is a convenience; the log above has the same information.
  }
}

if (failures.length > 0) {
  process.stdout.write(`\n${failures.length} bundle check(s) failed.\n`);
  process.exit(1);
}
process.stdout.write('\nAll bundle checks passed.\n');
