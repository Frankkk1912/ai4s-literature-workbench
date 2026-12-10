import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";

const source = (name) => readFileSync(new URL(`../${name}`, import.meta.url), "utf8");
const native = (value) => JSON.parse(JSON.stringify(value));

function loadPane() {
  const scope = vm.createContext({});
  vm.runInContext(source("src/evidence-pane.js"), scope, { filename: "evidence-pane.js" });
  return scope.LiteratureEvidencePane;
}

function createElement(tag) {
  const node = {
    tag,
    id: "",
    className: "",
    textContent: "",
    title: "",
    style: {},
    children: [],
    attributes: {},
    listeners: {},
    parent: null,
    setAttribute(name, value) { this.attributes[name] = String(value); if (name === "id") this.id = String(value); },
    appendChild(child) { this.children.push(child); child.parent = this; return child; },
    replaceChildren(...kids) { this.children = []; for (const child of kids) this.appendChild(child); },
    addEventListener(type, listener) { this.listeners[type] = listener; },
    async click() { return this.listeners.click?.({ preventDefault() {} }); },
  };
  return node;
}

function matches(node, selector) {
  if (selector.startsWith(".")) return node.className.split(/\s+/).includes(selector.slice(1));
  if (selector.startsWith("#")) return node.id === selector.slice(1);
  return node.tag === selector;
}

function walkAll(node, selector, found = []) {
  if (matches(node, selector)) found.push(node);
  for (const child of node.children || []) walkAll(child, selector, found);
  return found;
}

function createDocument() {
  const head = createElement("head");
  const doc = {
    head,
    documentElement: createElement("html"),
    createElement,
    getElementById(id) { return walkAll(head, "#" + id)[0] || null; },
  };
  return doc;
}

function text(node, selector) {
  return walkAll(node, selector).map((entry) => entry.textContent);
}

function flatText(node) {
  return (node.textContent || "") + (node.children || []).map(flatText).join("");
}

function model(overrides = {}) {
  return {
    status: "ready",
    unavailableReason: null,
    source: "disk",
    textStatus: "pdf_text",
    supportStatus: "located",
    readingFound: true,
    warnings: [],
    cards: [{
      cardId: "EC-ABCD1234-0001",
      slug: "alpha-review",
      quote: "The measured effect was stable.",
      page: 3,
      pageLabel: "1187",
      pageSource: "exact",
      supportTier: "full_text",
      origin: "disk",
      partial: false,
    }],
    ...overrides,
  };
}

test("body strings follow Zotero's locale and fall back to English", () => {
  const pane = loadPane();
  assert.equal(pane.localeOf({ locale: "zh-CN" }), "zh");
  assert.equal(pane.localeOf({ locale: "zh" }), "zh");
  assert.equal(pane.localeOf({ locale: "en-US" }), "en");
  assert.equal(pane.localeOf(null), "en");
  assert.equal(pane.stringsFor("zh").refresh, "刷新");
  assert.equal(pane.stringsFor("en").exact, "Exact page");
  assert.equal(pane.stringsFor("fr").noEvidence, pane.stringsFor("en").noEvidence);
  assert.match(pane.CSS, /CanvasText/);
  assert.match(pane.CSS, /prefers-color-scheme:\s*dark/);
});

test("renders cards, empty states, and note fallback without treating quotes as HTML", () => {
  const pane = loadPane();
  const doc = createDocument();
  const ready = pane.render(doc, model({
    cards: [model().cards[0], {
      ...model().cards[0],
      cardId: "EC-ABCD1234-0002",
      slug: "beta-review",
      quote: "<script>alert(1)</script>",
      supportTier: "abstract",
      page: null,
      pageLabel: null,
      pageSource: "none",
    }],
  }), "en", {});
  assert.deepEqual(text(ready, ".project"), ["alpha-review", "beta-review"]);
  assert.deepEqual(text(ready, ".tier"), ["Full text", "Abstract only"]);
  assert.match(text(ready, ".verify")[0], /Exact page/);
  assert.match(text(ready, ".verify")[0], /Source located/);
  assert.match(text(ready, ".verify")[1], /No page number/);
  assert.equal(text(ready, ".quote")[1], "<script>alert(1)</script>");
  assert.equal(text(ready, ".page")[0], "p. 3 (1187)");
  assert.equal(text(ready, ".text-status")[0], "Full text");

  const zh = pane.render(doc, model(), "zh", {});
  assert.equal(text(zh, ".tier")[0], "全文");
  assert.match(text(zh, ".verify")[0], /精确/);
  assert.match(text(zh, ".verify")[0], /已定位原文/);
  assert.equal(text(zh, ".page")[0], "第 3 页（1187）");

  const empty = pane.render(doc, model({ status: "empty", cards: [], readingFound: false, textStatus: null, supportStatus: null }), "zh", {});
  assert.equal(text(empty, ".status")[0], "这条文献还没有证据卡。");
  const unavailable = pane.render(doc, model({
    status: "unavailable", unavailableReason: "missing", source: "notes", cards: [{
      cardId: "EC-ABCD1234-0009", slug: "note-review", quote: "From the note.",
      page: null, pageLabel: "8", pageSource: null, supportTier: null, origin: "zotero_note", partial: true,
    }], readingFound: false, textStatus: null, supportStatus: null,
  }), "en", {});
  assert.equal(text(unavailable, ".status")[0], "No evidence directory yet.");
  assert.match(text(unavailable, ".from-note")[0], /From a Zotero note/);
  assert.equal(text(unavailable, ".quote")[0], "From the note.");
  assert.match(text(unavailable, ".verify")[0], /Page not recorded/);
  const abstract = pane.render(doc, model({
    status: "empty", cards: [], textStatus: "abstract_only", supportStatus: "needs_evidence", readingFound: true,
  }), "zh", {});
  assert.equal(text(abstract, ".status")[0], "仅有摘要，还没有证据卡。");
  assert.equal(text(abstract, ".support")[0], "仍缺证据");
});

test("registers an item-pane section, refreshes on file changes and the button, and degrades when the API is missing", async () => {
  const pane = loadPane();
  let section;
  const unregistered = [];
  const logs = [];
  let modelState = model();
  let token = "v1";
  let tick;
  const Zotero = {
    locale: "en-US",
    ItemPaneManager: {
      registerSection(options) { section = options; return "literature-metrics-evidence-trail"; },
      unregisterSection(id) { unregistered.push(id); },
    },
  };
  const registration = pane.register({
    Zotero,
    rootURI: "jar:fake.xpi!/",
    trail: {
      loadItem: async () => modelState,
      fingerprint: async () => token,
    },
    schedule(task, ms) { assert.equal(ms, pane.POLL_MS); tick = task; return 9; },
    cancel(id) { assert.equal(id, 9); tick = null; },
    log: (message) => logs.push(String(message)),
  });
  assert.equal(registration.available, true);
  assert.equal(section.paneID, pane.PANE_ID);
  assert.equal(section.pluginID, pane.PLUGIN_ID);
  assert.equal(section.header.l10nID, pane.HEADER_L10N_ID);
  assert.equal(section.sidenav.l10nID, pane.SIDENAV_L10N_ID);
  assert.equal(section.header.icon, "jar:fake.xpi!/icons/16/evidence.svg");
  assert.equal(section.sidenav.icon, "jar:fake.xpi!/icons/20/evidence.svg");
  assert.equal(section.header.icon.includes("book.svg"), false);

  const doc = createDocument();
  const body = createElement("section");
  const item = { key: "ABCD1234", libraryID: 1, isRegularItem: () => true };
  const note = { key: "NOTE1234", isRegularItem: () => false };
  let enabled = null;
  assert.equal(section.onItemChange({ body, doc, item: note, setEnabled: (value) => { enabled = value; } }), false);
  assert.equal(enabled, false);
  assert.equal(section.onItemChange({ body, doc, item, setEnabled: (value) => { enabled = value; } }), true);
  section.onInit({ body, doc, item });
  section.onRender({ body, doc, item });
  assert.match(flatText(body), /Loading evidence/);
  assert.match(flatText(body), /Refresh/);
  await section.onAsyncRender({ body, doc, item });
  assert.equal(text(body, ".quote")[0], "The measured effect was stable.");
  assert.equal(walkAll(body, "style").length > 0, true);
  assert.match(walkAll(body, "style")[0].textContent, /CanvasText/);

  modelState = model({ cards: [{ ...model().cards[0], quote: "Updated from disk." }] });
  token = "v1";
  await tick();
  assert.equal(text(body, ".quote")[0], "The measured effect was stable.");
  token = "v2";
  await tick();
  assert.equal(text(body, ".quote")[0], "Updated from disk.");

  modelState = model({ cards: [{ ...model().cards[0], quote: "Manual refresh." }] });
  await walkAll(body, ".refresh")[0].click();
  assert.equal(text(body, ".quote")[0], "Manual refresh.");

  section.onDestroy({ body });
  assert.equal(tick, null);
  registration.unregister();
  assert.deepEqual(unregistered, [registration.registeredID]);

  const missing = pane.register({ Zotero: {}, log: (message) => logs.push(String(message)) });
  assert.equal(missing.available, false);
  assert.equal(missing.reason, "missing-api");
  const rejected = pane.register({
    Zotero: { ItemPaneManager: { registerSection: () => false } },
    log: (message) => logs.push(String(message)),
  });
  assert.equal(rejected.reason, "register-rejected");
  const thrown = pane.register({
    Zotero: { ItemPaneManager: { registerSection() { throw new Error("zotero 6"); } } },
    log: (message) => logs.push(String(message)),
  });
  assert.equal(thrown.reason, "register-threw");
  assert.match(logs.join("\n"), /not available/);
  assert.match(logs.join("\n"), /rejected/);
  assert.match(logs.join("\n"), /zotero 6/);
  assert.equal(native(modelState.cards.map((card) => card.quote))[0], "Manual refresh.");
});

function ftlMessageValues(sourceText) {
  const values = [];
  for (const line of sourceText.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#") || trimmed.startsWith(".")) continue;
    const match = trimmed.match(/^([A-Za-z0-9_-]+)\s*=\s*(.*)$/);
    if (match && match[2].trim()) values.push(match[1] + " = " + match[2].trim());
  }
  return values;
}

test("item-pane fluent messages are attributes only, so they cannot erase the section body", () => {
  for (const file of ["locale/en-US/literature-metrics.ftl", "locale/zh-CN/literature-metrics.ftl"]) {
    const sourceText = readFileSync(new URL(`../${file}`, import.meta.url), "utf8");
    assert.deepEqual(ftlMessageValues(sourceText), [], file);
    assert.match(sourceText, /\.label\s*=/);
    assert.match(sourceText, /\.tooltiptext\s*=/);
  }
});

test("a XUL document with no head still shows Refresh and the empty state as HTML", async () => {
  const pane = loadPane();
  const xhtml = "http://www.w3.org/1999/xhtml";
  const made = [];
  function node(namespaceURI, tag) {
    const element = {
      namespaceURI, tag, className: "", textContent: "", title: "", children: [], attributes: {}, listeners: {},
      setAttribute(name, value) { this.attributes[name] = String(value); },
      appendChild(child) { this.children.push(child); child.parent = this; return child; },
      replaceChildren(...kids) {
        this.children = [];
        for (const child of kids) this.appendChild(child);
      },
      addEventListener(type, listener) { this.listeners[type] = listener; },
    };
    made.push(element);
    return element;
  }
  const doc = {
    documentElement: node("http://www.mozilla.org/keymaster/gatekeeper/there.is.only.xul", "window"),
    createElement(tag) { throw new Error("XUL createElement(" + tag + ") is invisible in the item pane"); },
    createElementNS(namespace, tag) {
      assert.equal(namespace, xhtml);
      return node(namespace, tag);
    },
    getElementById() { return null; },
  };
  const body = node(xhtml, "div");
  const logs = [];
  let section;
  const registration = pane.register({
    Zotero: {
      locale: "en-US",
      ItemPaneManager: { registerSection(options) { section = options; return "pane"; } },
    },
    rootURI: "jar:fake.xpi!/",
    trail: { loadItem: async () => { throw new Error("disk exploded"); }, fingerprint: async () => "x" },
    schedule() { return 1; },
    cancel() {},
    log: (message) => logs.push(String(message)),
  });
  const item = { key: "ABCD1234", isRegularItem: () => true };
  section.onRender({ body, doc, item });
  await section.onAsyncRender({ body, doc, item });
  const root = body.children[0];
  assert.equal(root.namespaceURI, xhtml);
  assert.equal(root.tag, "div");
  assert.equal(root.children.some((child) => child.tag === "style" && child.namespaceURI === xhtml), true);
  assert.match(flatText(root), /Refresh/);
  assert.match(flatText(root), /could not be read/);
  assert.match(logs.join("\n"), /disk exploded/);
  assert.equal(made.every((entry) => entry.namespaceURI === xhtml || entry.tag === "window"), true);
  registration.unregister();
});
