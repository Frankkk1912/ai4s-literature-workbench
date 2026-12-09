// Resolves the plugin root for root mcp.json and starts the committed bundle.
//
// Cursor expands ${CURSOR_PLUGIN_ROOT} in mcp.json args, env, and cwd, and leaves
// ${PLUGIN_ROOT} literal. Agent Plugins hosts (ChatGPT desktop and other spec
// clients) expand only ${PLUGIN_ROOT} and ${PLUGIN_DATA}, leave every other
// ${...} token literal, and reject a cwd that is not plugin-relative or one of
// those two tokens. mcp.json therefore passes both tokens as arguments and does
// not set a host-specific cwd. This launcher keeps the first candidate that is
// a real directory and runs the bundle with that directory as its working directory.
//
// Candidate order must match the bootstrap string in mcp.json (args, then env):
//   argv PLUGIN_ROOT, argv CURSOR_PLUGIN_ROOT, env PLUGIN_ROOT,
//   env CURSOR_PLUGIN_ROOT, env CLAUDE_PLUGIN_ROOT.
import { spawn } from 'node:child_process';
import { existsSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';

export const MCP_BOOTSTRAP = [
  "const fs=require('node:fs');const path=require('node:path');const {pathToFileURL}=require('node:url');",
  "function directory(value){if(typeof value!=='string'||value.length===0||value.includes('${'))return false;try{return fs.statSync(value).isDirectory();}catch{return false;}}",
  "const root=[process.argv[2],process.argv[3],process.env.PLUGIN_ROOT,process.env.CURSOR_PLUGIN_ROOT,process.env.CLAUDE_PLUGIN_ROOT].find(directory);",
  "if(!root){console.error('ai4s-literature-workbench: plugin root was not resolved from PLUGIN_ROOT or CURSOR_PLUGIN_ROOT.');process.exit(1);}",
  "import(pathToFileURL(path.join(root,'scripts/launch-plugin-mcp.mjs')).href).then((mod)=>mod.launch(process.argv[1])).catch((error)=>{console.error(error instanceof Error?error.message:String(error));process.exit(1);});",
].join('');

export function pluginRootFrom(candidates) {
  for (const value of candidates) {
    if (typeof value !== 'string' || value.length === 0 || value.includes('${')) continue;
    try {
      if (statSync(value).isDirectory()) return value;
    } catch {
      // Missing path, or not a directory: try the next host token.
    }
  }
  return '';
}

export function resolveBundleEntry(root, entryRelative) {
  if (!root || typeof entryRelative !== 'string' || entryRelative.length === 0 || entryRelative.includes('\0')) {
    return '';
  }
  if (!existsSync(root)) return '';
  const entry = resolve(root, entryRelative);
  if (!existsSync(entry)) return '';
  let realRoot;
  let realEntry;
  try {
    realRoot = realpathSync(root);
    realEntry = realpathSync(entry);
  } catch {
    return '';
  }
  const rel = relative(realRoot, realEntry);
  if (!rel || isAbsolute(rel) || rel === '..' || rel.startsWith(`..${sep}`) || rel.startsWith('../')) return '';
  return realEntry;
}

function candidatesFromProcess() {
  return [
    process.argv[2],
    process.argv[3],
    process.env.PLUGIN_ROOT,
    process.env.CURSOR_PLUGIN_ROOT,
    process.env.CLAUDE_PLUGIN_ROOT,
  ];
}

export function launch(entryRelative) {
  const root = pluginRootFrom(candidatesFromProcess());
  if (!root) {
    console.error('ai4s-literature-workbench: plugin root was not resolved from PLUGIN_ROOT or CURSOR_PLUGIN_ROOT.');
    process.exit(1);
  }
  const entry = resolveBundleEntry(root, entryRelative);
  if (!entry) {
    console.error(`ai4s-literature-workbench: bundle entry is missing or outside the plugin root (${entryRelative}).`);
    process.exit(1);
  }
  const child = spawn(process.execPath, [entry], {
    cwd: root,
    stdio: 'inherit',
    env: process.env,
  });
  child.on('error', (error) => {
    console.error(error.message);
    process.exit(1);
  });
  child.on('exit', (code, signal) => {
    process.exit(signal ? 1 : (code ?? 1));
  });
}
