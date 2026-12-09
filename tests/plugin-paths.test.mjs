// Plugin MCP paths must not depend on the directory in which a session starts.
import assert from 'node:assert/strict';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';

const readJson = (file) => JSON.parse(readFileSync(new URL(`../${file}`, import.meta.url), 'utf8'));
const projectMcp = readJson('.mcp.json').mcpServers;

// The Claude manifest loads release .mcpb files by URL instead (see
// claude-plugin-mcpb.test.mjs); its release archive copy is checked by verify-release.
for (const [host, variable] of [
  ['codebuddy', '${CODEBUDDY_PLUGIN_ROOT}'],
]) {
  const file = `.${host}-plugin/plugin.json`;
  const plugin = readJson(file);

  test(`${host} plugin MCP config has no ./ relative args or cwd`, () => {
    assert.equal(plugin.version, readJson('.codex-plugin/plugin.json').version);
    assert.deepEqual(Object.keys(plugin.mcpServers).sort(), Object.keys(projectMcp).sort());
    for (const [name, server] of Object.entries(plugin.mcpServers)) {
      assert.equal(server.command, 'node');
      assert.equal(server.cwd, variable);
      assert.ok(!server.cwd.startsWith('./') && server.cwd !== '.');
      assert.ok(server.args.every((arg) => !arg.startsWith('./')), `${file}: ${name} has relative args`);
      assert.deepEqual(server.args, projectMcp[name].args.map((arg) => arg.replace(/^\./, variable)));
      assert.deepEqual(server.env, projectMcp[name].env);
    }
  });

  test(`${host} source entries start from a scratch session, including a plugin path with spaces`, () => {
    const work = mkdtempSync(join(tmpdir(), 'ai4s plugin paths-'));
    const root = join(work, 'plugin with spaces');
    const scratch = join(work, 'scratch-session');
    mkdirSync(scratch, { recursive: true });
    const expand = (text) => text.replaceAll(variable, root);
    try {
      for (const server of Object.values(plugin.mcpServers)) {
        const entry = expand(server.args[0]);
        const cwd = expand(server.cwd);
        assert.ok(isAbsolute(entry) && isAbsolute(cwd));
        mkdirSync(dirname(entry), { recursive: true });
        // A stand-in at the declared source entry proves Node and cwd resolution,
        // without building either server or needing the user's configuration.
        writeFileSync(entry, 'console.log(JSON.stringify({ cwd: process.cwd(), entry: process.argv[1] }));');
        const child = spawnSync(process.execPath, ['-e', `
          const { spawnSync } = require('node:child_process');
          const child = spawnSync(process.execPath, ${JSON.stringify(server.args.map(expand))}, {
            cwd: ${JSON.stringify(cwd)}, encoding: 'utf8'
          });
          process.stdout.write(child.stdout || '');
          process.stderr.write(child.stderr || '');
          process.exit(child.status ?? 1);
        `], { cwd: scratch, encoding: 'utf8' });
        assert.equal(child.status, 0, child.stderr);
        const actual = JSON.parse(child.stdout);
        // macOS exposes /var as a symlink to /private/var; compare canonical paths.
        assert.equal(realpathSync(actual.cwd), realpathSync(root));
        assert.equal(realpathSync(actual.entry), realpathSync(entry));
      }
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });
}

test('the shared project MCP config stays relative for non-plugin hosts', () => {
  assert.deepEqual(projectMcp['ai4s-literature-zotero'].args, ['./runtime/bundle/index.mjs']);
  assert.deepEqual(projectMcp['ai4s-literature-fulltext'].args, ['./fulltext-runtime/bundle/index.mjs']);
  for (const server of Object.values(projectMcp)) assert.equal(server.cwd, '.');
});

test('Cursor / Agent Plugins mcp.json keeps both plugin-root tokens and the shared bootstrap', async () => {
  const { MCP_BOOTSTRAP } = await import('../scripts/launch-plugin-mcp.mjs');
  const cursor = readJson('mcp.json');
  assert.deepEqual(Object.keys(cursor.mcpServers).sort(), Object.keys(projectMcp).sort());
  for (const [name, relativeEntry] of [
    ['ai4s-literature-zotero', 'runtime/bundle/index.mjs'],
    ['ai4s-literature-fulltext', 'fulltext-runtime/bundle/index.mjs'],
  ]) {
    assert.equal(cursor.mcpServers[name].command, 'node');
    assert.equal(cursor.mcpServers[name].cwd, undefined);
    assert.deepEqual(cursor.mcpServers[name].args, [
      '-e',
      MCP_BOOTSTRAP,
      relativeEntry,
      '${PLUGIN_ROOT}',
      '${CURSOR_PLUGIN_ROOT}',
    ]);
  }
  assert.deepEqual(
    cursor.mcpServers['ai4s-literature-zotero'].env,
    projectMcp['ai4s-literature-zotero'].env,
  );
  const install = readFileSync(new URL('../INSTALL.md', import.meta.url), 'utf8');
  assert.match(install, /\$\{PLUGIN_ROOT\}/);
  assert.match(install, /\$\{CURSOR_PLUGIN_ROOT\}/);
  assert.doesNotMatch(install, /treat dual-placeholder compatibility as follow-up/);
});

test('mcp.json launcher accepts Cursor expansion, Agent Plugins expansion, or PLUGIN_ROOT in the environment', async () => {
  const cursor = readJson('mcp.json');
  const server = cursor.mcpServers['ai4s-literature-zotero'];
  const work = mkdtempSync(join(tmpdir(), 'ai4s plugin root-'));
  const root = join(work, 'plugin with spaces');
  const scratch = join(work, 'scratch-session');
  mkdirSync(join(root, 'runtime', 'bundle'), { recursive: true });
  mkdirSync(join(root, 'scripts'), { recursive: true });
  mkdirSync(scratch, { recursive: true });
  cpSync(new URL('../scripts/launch-plugin-mcp.mjs', import.meta.url), join(root, 'scripts', 'launch-plugin-mcp.mjs'));
  const entry = join(root, 'runtime', 'bundle', 'index.mjs');
  writeFileSync(entry, 'console.log(JSON.stringify({ cwd: process.cwd(), entry: process.argv[1] }));');
  const baseEnv = { ...process.env };
  delete baseEnv.PLUGIN_ROOT;
  delete baseEnv.CURSOR_PLUGIN_ROOT;
  delete baseEnv.CLAUDE_PLUGIN_ROOT;
  const run = (expand, extraEnv = {}) => spawnSync(process.execPath, server.args.map(expand), {
    cwd: scratch,
    encoding: 'utf8',
    env: { ...baseEnv, ...extraEnv },
  });
  try {
    const cases = [
      {
        label: 'Cursor expands CURSOR_PLUGIN_ROOT only',
        expand: (arg) => arg.replaceAll('${CURSOR_PLUGIN_ROOT}', root),
        env: {},
      },
      {
        label: 'Agent Plugins expands PLUGIN_ROOT only',
        expand: (arg) => arg.replaceAll('${PLUGIN_ROOT}', root),
        env: { PLUGIN_ROOT: root },
      },
      {
        label: 'environment PLUGIN_ROOT when neither token expands',
        expand: (arg) => arg,
        env: { PLUGIN_ROOT: root },
      },
    ];
    for (const item of cases) {
      const child = run(item.expand, item.env);
      assert.equal(child.status, 0, `${item.label}\n${child.stderr}`);
      const actual = JSON.parse(child.stdout);
      assert.equal(realpathSync(actual.cwd), realpathSync(root), item.label);
      assert.equal(realpathSync(actual.entry), realpathSync(entry), item.label);
    }
    const missing = run((arg) => arg);
    assert.notEqual(missing.status, 0);
    assert.match(missing.stderr, /plugin root was not resolved/);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test('bundle entry resolution stays inside the plugin root', async () => {
  const { resolveBundleEntry } = await import('../scripts/launch-plugin-mcp.mjs');
  const work = mkdtempSync(join(tmpdir(), 'ai4s plugin entry-'));
  const root = join(work, 'plugin');
  const outside = join(work, 'outside.mjs');
  mkdirSync(join(root, 'runtime', 'bundle'), { recursive: true });
  const entry = join(root, 'runtime', 'bundle', 'index.mjs');
  writeFileSync(entry, '');
  writeFileSync(outside, '');
  try {
    assert.equal(realpathSync(resolveBundleEntry(root, 'runtime/bundle/index.mjs')), realpathSync(entry));
    assert.equal(resolveBundleEntry(root, '../outside.mjs'), '');
    assert.equal(resolveBundleEntry(root, outside), '');
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});
