import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";

const source = (file) => readFileSync(new URL(`../${file}`, import.meta.url), "utf8");
const entryId = "literature-metrics-find-pdf-menuitem";

function item(libraryID, key, regular = true) {
  return { libraryID, key, isRegularItem: () => regular };
}

function harness({ confirm = () => true, findFile = () => ({ key: "PDF12345" }), missing = "" } = {}) {
  const calls = [];
  const lookups = [];
  const loaded = [];
  const errors = [];
  const prompts = [];
  const alerts = [];
  const items = new Map();
  let window = null;
  let selected = [];
  const Zotero = {
    initializationPromise: Promise.resolve(),
    getMainWindow: () => window,
    Items: {
      getByLibraryAndKey(libraryID, key) {
        lookups.push([libraryID, key]);
        return items.get(`${libraryID}:${key}`);
      },
    },
    Libraries: { userLibraryID: 1 },
    Groups: { getAll: () => [{ libraryID: 42 }] },
    Attachments: {
      canFindFileForItem: () => true,
      async addAvailableFile(target) { calls.push(target); return findFile(target); },
    },
    logError: (message) => errors.push(message),
    debug() {},
  };
  let moduleContext;
  const Services = {
    prompt: {
      confirm(_window, title, message) { prompts.push({ title, message }); return confirm(); },
      alert(_window, title, message) { alerts.push({ title, message }); },
    },
    scriptloader: { loadSubScript(file, scope) {
      loaded.push(file);
      if (file === missing) throw new Error("fixture load failure");
      if (file === "src/find-pdf.js" || file === "src/find-pdf-menu.js") {
        moduleContext ??= vm.createContext(scope);
        vm.runInContext(source(file), moduleContext);
      } else if (file === "src/literature-metrics.js") {
        scope.LiteratureMetrics = { start: async () => {}, stop: async () => {} };
      } else if (file === "src/plugin-channel.js") {
        scope.LiteraturePluginChannel = { createDesktop: () => ({ start: async () => {}, stop: async () => {} }) };
      }
    } },
  };
  const scope = vm.createContext({
    Zotero, Components: {}, IOUtils: {}, PathUtils: {},
    ChromeUtils: { importESModule: () => ({ Services, setInterval: () => 1, clearInterval: () => {} }) },
  });
  vm.runInContext(source("bootstrap.js"), scope);

  function makeNode() {
    const listeners = new Map();
    return {
      listeners, children: [], attributes: {},
      setAttribute(name, value) { this.attributes[name] = value; },
      appendChild(element) { this.children.push(element); element.parent = this; },
      remove() { this.parent.children = this.parent.children.filter((child) => child !== this); },
      addEventListener(name, callback) { listeners.set(name, callback); },
      removeEventListener(name, callback) { if (listeners.get(name) === callback) listeners.delete(name); },
      dispatch(name) { return listeners.get(name)?.({ target: this }); },
    };
  }

  function open() {
    const menu = makeNode();
    window = Object.assign(makeNode(), {
      document: { getElementById: () => menu, createXULElement: makeNode },
      ZoteroPane: { getSelectedItems: () => selected },
    });
    return { window, menu };
  }

  const data = { rootURI: "", version: "0.5.0" };
  return {
    calls, lookups, prompts, alerts, loaded, errors, items, open,
    select: (targets) => { selected = targets; },
    start: () => scope.startup(data),
    stop: () => scope.shutdown(),
    loadedWindow: (target) => scope.onMainWindowLoad({ ...data, window: target }),
  };
}

test("looks up the selected library and key, including when that key also exists in the personal library", async () => {
  const h = harness();
  const { menu } = h.open();
  const target = item(42, "SAME1234");
  const personal = item(1, target.key);
  h.items.set(`1:${target.key}`, personal);
  h.items.set(`42:${target.key}`, target);
  h.select([target, item(42, "NONREG01", false)]);
  await h.start();
  const [entry] = menu.children;
  assert.equal(entry.id, entryId);
  assert.equal(entry.attributes.label, "Find Available PDF (Workbench)");
  menu.dispatch("popupshowing");
  assert.equal(entry.hidden, false);
  await entry.dispatch("command");
  assert.deepEqual(h.lookups, [[42, "SAME1234"]]);
  assert.deepEqual(h.calls, [target]);
  assert.equal(h.prompts.length, 1);
  assert.match(h.alerts[0].message, /Attached 1 PDF/);
  await h.stop();
});

test("canceling or exceeding 50 regular items performs zero lookup", async () => {
  const h = harness({ confirm: () => false });
  const { menu } = h.open();
  await h.start();
  h.select([item(42, "ABCD1234")]);
  await menu.children[0].dispatch("command");
  assert.equal(h.prompts.length, 1);
  h.select(Array.from({ length: 51 }, (_, i) => item(42, String(i).padStart(8, "0"))));
  menu.dispatch("popupshowing");
  assert.equal(menu.children[0].hidden, false);
  await menu.children[0].dispatch("command");
  assert.equal(h.prompts.length, 1);
  assert.deepEqual(h.lookups, []);
  assert.match(h.alerts[0].message, /at most 50/);
  await h.stop();
});

test("attaches once to a late window, detaches on unload and shutdown, and drops a pending confirmation on unload", async () => {
  let approve;
  const h = harness({ confirm: () => new Promise((resolve) => { approve = resolve; }) });
  await h.start();
  const first = h.open();
  await h.loadedWindow(first.window);
  await h.loadedWindow(first.window);
  assert.equal(first.menu.children.length, 1);
  h.select([item(3, "ABCD1234")]);
  const [entry] = first.menu.children;
  const pending = entry.dispatch("command");
  assert.equal(entry.disabled, true);
  await entry.dispatch("command");
  assert.equal(h.prompts.length, 1);
  first.window.dispatch("unload");
  approve(true);
  await pending;
  assert.deepEqual(h.lookups, []);
  assert.equal(first.menu.children.length, 0);
  assert.equal(first.menu.listeners.size, 0);
  assert.equal(entry.listeners.size, 0);

  const second = h.open();
  await h.loadedWindow(second.window);
  assert.equal(second.menu.children.length, 1);
  await h.stop();
  assert.equal(second.menu.children.length, 0);
  assert.equal(second.window.listeners.size, 0);
});

test("keeps looking up remaining items if one fails and blocks double-clicks during execution", async () => {
  let release;
  const h = harness({ findFile: (target) => target.key === "ABCD1234"
    ? new Promise((_resolve, reject) => { release = () => reject(new Error("fixture item failed")); })
    : { key: "PDF12345" } });
  const { menu } = h.open();
  const targets = [item(3, "ABCD1234"), item(3, "EFGH5678")];
  for (const target of targets) h.items.set(`3:${target.key}`, target);
  h.select(targets);
  await h.start();
  const entry = menu.children[0];
  const pending = entry.dispatch("command");
  await Promise.resolve();
  await entry.dispatch("command");
  release();
  await pending;
  assert.deepEqual(h.calls, targets);
  assert.equal(h.prompts.length, 1);
  assert.match(h.alerts[0].message, /Attached 1 PDF.*Failed: 1/);
  assert.equal(entry.disabled, false);
  await h.stop();
});

for (const missing of ["src/find-pdf.js", "src/find-pdf-menu.js"]) {
  test(`isolates a load failure in ${missing} from the other plugin features`, async () => {
    const h = harness({ missing });
    const { menu } = h.open();
    await h.start();
    assert.equal(menu.children.length, 0);
    assert.equal(h.errors.length, 1);
    assert.match(h.errors[0], /fixture load failure/);
    assert.ok(h.loaded.includes("src/literature-metrics.js"));
    assert.ok(h.loaded.includes("src/plugin-channel.js"));
    if (missing === "src/find-pdf.js") assert.ok(!h.loaded.includes("src/find-pdf-menu.js"));
    await h.stop();
  });
}
