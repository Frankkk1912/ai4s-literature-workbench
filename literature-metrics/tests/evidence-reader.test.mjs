import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";

const source = (name) => readFileSync(new URL(`../${name}`, import.meta.url), "utf8");

function load() {
  const scope = vm.createContext({});
  vm.runInContext(source("src/evidence-reader.js"), scope, { filename: "evidence-reader.js" });
  vm.runInContext(source("src/evidence-pane.js"), scope, { filename: "evidence-pane.js" });
  return scope;
}

function card(overrides = {}) {
  return {
    cardId: "EC-ABCD1234-0001",
    attachmentKey: "PDFKEY01",
    supportTier: "full_text",
    pageSource: "exact",
    page: 3,
    quote: "Quoted.",
    ...overrides,
  };
}

function zotero(calls, attachment) {
  return {
    Items: {
      getByLibraryAndKey(libraryID, key) {
        calls.lookups.push({ libraryID, key });
        return key === "PDFKEY01" ? attachment : null;
      },
    },
    Reader: {
      open(...args) { calls.opens.push(args); return Promise.resolve({ id: args[0] }); },
    },
  };
}

test("exact pages open at a 0-based pageIndex, including the first page", async () => {
  const { LiteratureEvidenceReader } = load();
  const calls = { lookups: [], opens: [] };
  const attachment = { id: 42, key: "PDFKEY01", isPDFAttachment: () => true };
  const reader = LiteratureEvidenceReader.createDesktop({ Zotero: zotero(calls, attachment) });
  const item = { libraryID: 7, key: "ABCD1234" };
  const jumped = await reader.open(card({ page: 3 }), item);
  assert.equal(jumped.action, "opened");
  assert.equal(jumped.pageIndex, 2);
  assert.equal(JSON.stringify(calls.opens[0]), JSON.stringify([42, { pageIndex: 2 }]));
  const first = await reader.open(card({ page: 1 }), item);
  assert.equal(first.pageIndex, 0);
  assert.equal(JSON.stringify(calls.opens[1]), JSON.stringify([42, { pageIndex: 0 }]));
  assert.equal(calls.opens[1].length, 2);
});

test("approximate and missing pages open the attachment without a page argument", async () => {
  const { LiteratureEvidenceReader } = load();
  const calls = { lookups: [], opens: [] };
  const reader = LiteratureEvidenceReader.createDesktop({
    Zotero: zotero(calls, { id: 9, isPDFAttachment: () => true }),
  });
  const item = { libraryID: 1, key: "ABCD1234" };
  for (const pageSource of ["approximate", "none"]) {
    const result = await reader.open(card({ pageSource, page: pageSource === "none" ? null : 4 }), item);
    assert.equal(result.action, "opened");
    assert.equal(result.pageIndex, null);
  }
  assert.deepEqual(calls.opens, [[9], [9]]);
});

test("abstract-only cards and cards without a PDF do not call Reader.open", async () => {
  const { LiteratureEvidenceReader } = load();
  const calls = { lookups: [], opens: [] };
  const reader = LiteratureEvidenceReader.createDesktop({
    Zotero: zotero(calls, { id: 9, isPDFAttachment: () => false, attachmentContentType: "text/html" }),
  });
  const item = { libraryID: 1, key: "ABCD1234" };
  assert.equal((await reader.open(card({ supportTier: "abstract" }), item)).reason, "abstract-only");
  assert.equal((await reader.open(card({ attachmentKey: null, pageSource: "none", page: null }), item)).reason, "no-attachment");
  assert.equal((await reader.open(card(), item)).reason, "missing-attachment");
  const missingReader = LiteratureEvidenceReader.createDesktop({
    Zotero: { Items: { getByLibraryAndKey: () => ({ id: 3, isPDFAttachment: () => true }) } },
  });
  const unavailable = await missingReader.open(card(), item);
  assert.equal(unavailable.reason, "unavailable");
  assert.deepEqual(calls.opens, []);
});

test("a reader failure is reported and does not escape", async () => {
  const { LiteratureEvidenceReader } = load();
  const reader = LiteratureEvidenceReader.createDesktop({
    Zotero: {
      Items: { getByLibraryAndKey: () => ({ id: 5, isPDFAttachment: () => true }) },
      Reader: { open() { throw new Error("reader boom"); } },
    },
  });
  const result = await reader.open(card(), { libraryID: 1, key: "ABCD1234" });
  assert.equal(result.reason, "unavailable");
  assert.match(result.error, /reader boom/);
});

test("the pane disables abstract cards and opens exact cards from a click", async () => {
  const { LiteratureEvidenceReader, LiteratureEvidencePane } = load();
  const calls = { lookups: [], opens: [] };
  const reader = LiteratureEvidenceReader.createDesktop({
    Zotero: zotero(calls, { id: 11, isPDFAttachment: () => true }),
  });
  const doc = {
    head: { children: [], appendChild(child) { this.children.push(child); } },
    createElement(tag) {
      return {
        tag, className: "", textContent: "", title: "", children: [], attributes: {}, listeners: {},
        setAttribute(name, value) { this.attributes[name] = String(value); },
        appendChild(child) { this.children.push(child); return child; },
        addEventListener(type, listener) { this.listeners[type] = listener; },
        click() { return this.listeners.click?.({}); },
      };
    },
    getElementById() { return null; },
  };
  function cards(root) {
    const found = [];
    (function visit(node) {
      if ((node.className || "").split(/\s+/).includes("card")) found.push(node);
      for (const child of node.children || []) visit(child);
    })(root);
    return found;
  }
  const item = { libraryID: 1, key: "ABCD1234" };
  const root = LiteratureEvidencePane.render(doc, {
    status: "ready",
    source: "disk",
    textStatus: "pdf_text",
    supportStatus: "located",
    readingFound: true,
    warnings: [],
    cards: [
      card({ quote: "Jump." }),
      card({ cardId: "EC-ABCD1234-0002", supportTier: "abstract", quote: "Abstract." }),
    ],
  }, "zh", {
    plan: (entry) => reader.plan(entry),
    onOpen: (entry) => reader.open(entry, item),
  });
  const [exact, abstract] = cards(root);
  assert.equal(exact.attributes.role, "button");
  assert.equal(exact.title, "在这一页打开 PDF。");
  assert.equal(abstract.attributes["aria-disabled"], "true");
  assert.equal(abstract.title, "仅有摘要的卡片不能跳转到 PDF 页。");
  assert.equal(abstract.listeners.click, undefined);
  await exact.click();
  assert.equal(JSON.stringify(calls.opens), JSON.stringify([[11, { pageIndex: 2 }]]));
});
