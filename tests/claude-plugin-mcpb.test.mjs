// The Claude plugin manifest loads the two tool servers from this release's .mcpb
// files, so a Claude Code marketplace install from GitHub needs no build step.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { claudeMcpbUrls, MCPB_SERVERS } from "../scripts/claude-mcpb-urls.mjs";

const read = (path) => JSON.parse(readFileSync(new URL(`../${path}`, import.meta.url), "utf8"));
const plugin = read(".claude-plugin/plugin.json");

test("the Claude plugin manifest names this version's two release .mcpb files", () => {
  assert.deepEqual(plugin.mcpServers, claudeMcpbUrls(plugin.version));
  for (const url of plugin.mcpServers) {
    assert.match(url, new RegExp(`/releases/download/v${plugin.version.replaceAll(".", "\\.")}/[a-z0-9-]+-${plugin.version.replaceAll(".", "\\.")}\\.mcpb$`));
  }
});

test("each bundle is named like the server it replaces, so tool names stay the same", () => {
  const project = Object.keys(read(".mcp.json").mcpServers).sort();
  assert.deepEqual([...MCPB_SERVERS].sort(), project);
  assert.equal(read("release/mcpb/manifest.json").name, "ai4s-literature-zotero");
  assert.equal(read("release/mcpb-fulltext/manifest.json").name, "ai4s-literature-fulltext");
});

test("the bundles start without any setting and run on Linux too", () => {
  for (const file of ["release/mcpb/manifest.json", "release/mcpb-fulltext/manifest.json"]) {
    const manifest = read(file);
    for (const [key, option] of Object.entries(manifest.user_config ?? {})) {
      assert.equal(option.required, false, `${file}: ${key} must stay optional, or the server will not start after install`);
    }
    assert.deepEqual([...manifest.compatibility.platforms].sort(), ["darwin", "linux", "win32"]);
  }
});

test("the zotero bundle keeps the workbench tool profile the plugin used before", () => {
  const env = read("release/mcpb/manifest.json").server.mcp_config.env;
  const before = read(".mcp.json").mcpServers["ai4s-literature-zotero"].env;
  assert.equal(env.LITERATURE_ZOTERO_MCP_TOOL_PROFILE, before.LITERATURE_ZOTERO_MCP_TOOL_PROFILE);
  assert.equal(env.ZOTEUS_EMBEDDINGS, before.ZOTEUS_EMBEDDINGS);
});
