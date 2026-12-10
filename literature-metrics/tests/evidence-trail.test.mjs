import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { posix, win32 } from "node:path";
import test from "node:test";
import vm from "node:vm";

const source = (name) => readFileSync(new URL(`../${name}`, import.meta.url), "utf8");
// Values returned from vm.runInContext keep that realm's Array prototype, which
// deepStrictEqual rejects even when the elements are equal. Round-trip through JSON.
const native = (value) => JSON.parse(JSON.stringify(value));

function loadTrail() {
  const scope = vm.createContext({});
  vm.runInContext(source("src/data-dir.js"), scope, { filename: "data-dir.js" });
  vm.runInContext(source("src/evidence-trail.js"), scope, { filename: "evidence-trail.js" });
  return scope;
}

function memory(entries) {
  const files = new Map(Object.entries(entries));
  const writes = [];
  function statSync(path) {
    if (files.has(path)) return files.get(path);
    const prefix = path.endsWith("/") ? path : path + "/";
    for (const key of files.keys()) {
      if (key.startsWith(prefix)) return { type: "directory", size: 0, mtimeMs: 1 };
    }
    return null;
  }
  const io = {
    join: (...parts) => posix.join(...parts),
    write() { writes.push("write"); throw new Error("evidence trail must not write"); },
    async stat(path) {
      const info = statSync(path);
      if (!info) return null;
      if (info.symlink) {
        const error = new Error("Unsafe evidence symlink.");
        error.code = "symlink";
        throw error;
      }
      return {
        type: info.type || "regular",
        size: info.size ?? String(info.text || "").length,
        mtimeMs: info.mtimeMs ?? 1,
      };
    },
    async list(path) {
      const info = statSync(path);
      if (!info) return null;
      if (info.symlink) {
        const error = new Error("Unsafe evidence symlink.");
        error.code = "symlink";
        throw error;
      }
      if ((info.type || "directory") !== "directory") {
        const error = new Error("Not a directory.");
        error.code = "unreadable";
        throw error;
      }
      const prefix = path.endsWith("/") ? path : path + "/";
      const names = new Set();
      for (const key of files.keys()) {
        if (!key.startsWith(prefix)) continue;
        names.add(key.slice(prefix.length).split("/")[0]);
      }
      return [...names];
    },
    async readText(path) {
      const info = files.get(path);
      if (!info) return null;
      if (info.symlink) {
        const error = new Error("Unsafe evidence symlink.");
        error.code = "symlink";
        throw error;
      }
      if (info.oversized) {
        const error = new Error("Evidence file is too large.");
        error.code = "oversized";
        throw error;
      }
      return info.text ?? "";
    },
  };
  return { io, writes };
}

function card(overrides = {}) {
  return {
    schema_version: "1.0",
    card_id: "EC-ABCD1234-0001",
    item_key: "ABCD1234",
    attachment_key: "PDFKEY01",
    quote: "The measured effect was stable.",
    claim: "The effect holds in the reported sample.",
    page: 3,
    page_label: "1187",
    page_source: "exact",
    support_tier: "full_text",
    ...overrides,
  };
}

function jsonl(...rows) {
  return rows.map((row) => JSON.stringify(row)).join("\n") + "\n";
}

function noteHtml(slug, itemKey, cards) {
  return [
    `<div data-schema-version="9">`,
    `<h1>AI4S-Evidence: ${slug}</h1>`,
    `<p>[AI4S-Evidence-Note:v1:${slug}:${itemKey}]</p>`,
    ...cards.flatMap((entry) => [
      `<h2>[AI4S-Evidence-Card:v1:${entry.cardId}]</h2>`,
      `<p><strong>Page:</strong> ${entry.page}</p>`,
      `<p><strong>Quote:</strong> ${entry.quote}</p>`,
      `<p><strong>Claim:</strong> ${entry.claim || ""}</p>`,
    ]),
    `</div>`,
  ].join("\n");
}

function reading(overrides = {}) {
  return JSON.stringify({
    schema_version: "1.0",
    item_key: "ABCD1234",
    text_status: "pdf_text",
    updated_at: "2026-01-01T00:00:00.000Z",
    units: [],
    ...overrides,
  });
}

const userLibrary = { type: "user", ids: [0], aliases: true };

test("resolves the workbench data directory the same way on every platform", () => {
  const { LiteratureDataDir } = loadTrail();
  const cases = [
    { platform: "win32", env: { APPDATA: "C:\\Users\\me\\AppData\\Roaming" }, home: "C:\\Users\\me",
      expected: "C:\\Users\\me\\AppData\\Roaming\\literature-zotero-mcp" },
    { platform: "win32", env: {}, home: "C:\\Users\\me",
      expected: "C:\\Users\\me\\AppData\\Roaming\\literature-zotero-mcp" },
    { platform: "darwin", env: {}, home: "/Users/me",
      expected: "/Users/me/Library/Application Support/literature-zotero-mcp" },
    { platform: "linux", env: { XDG_DATA_HOME: "/xdg" }, home: "/home/me",
      expected: "/xdg/literature-zotero-mcp" },
    { platform: "linux", env: {}, home: "/home/me",
      expected: "/home/me/.local/share/literature-zotero-mcp" },
  ];
  for (const entry of cases) {
    const paths = entry.platform === "win32" ? win32 : posix;
    const resolved = LiteratureDataDir.resolve({
      env: (key) => entry.env[key] || "",
      isWin: entry.platform === "win32",
      isMac: entry.platform === "darwin",
      home: entry.home,
      join: paths.join,
    });
    assert.equal(resolved, entry.expected, entry.platform);
  }
  const override = LiteratureDataDir.resolve({
    env: (key) => ({ LITERATURE_ZOTERO_MCP_DATA_DIR: "/custom", ZOTEUS_DATA_DIR: "/ignored" }[key] || ""),
    isWin: false, isMac: false, home: "/home/me", join: posix.join,
  });
  assert.equal(override, "/custom");
  const legacy = LiteratureDataDir.resolve({
    env: (key) => (key === "ZOTEUS_DATA_DIR" ? "/legacy" : ""),
    isWin: false, isMac: true, home: "/Users/me", join: posix.join,
  });
  assert.equal(legacy, "/legacy");
});

test("aggregates active cards across review projects and attaches close reading", async () => {
  const trail = loadTrail().LiteratureEvidenceTrail.create(memory({
    "/data": { type: "directory", mtimeMs: 4, size: 0 },
    "/data/reviews/user-0/alpha-review/evidence.jsonl": { text: jsonl(
      card(),
      card({ card_id: "EC-ABCD1234-0002", quote: "Deleted quote.", deleted_at: "2026-02-01T00:00:00.000Z" }),
      card({ card_id: "EC-OTHERKEY-0001", item_key: "OTHERKEY", quote: "Different item." }),
      "{not json",
    ), mtimeMs: 10 },
    "/data/reviews/user-0/beta-review/evidence.jsonl": { text: jsonl(card({
      card_id: "EC-ABCD1234-0003", quote: "Second project quote.", support_tier: "abstract",
      page: null, page_label: null, page_source: "none", attachment_key: null,
    })), mtimeMs: 11 },
    "/data/reviews/user-15/cloud-review/evidence.jsonl": { text: jsonl(card({
      card_id: "EC-ABCD1234-0004", quote: "Cloud user library quote.",
    })), mtimeMs: 12 },
    "/data/reviews/group-9/secret/evidence.jsonl": { text: jsonl(card({
      card_id: "EC-ABCD1234-0009", quote: "Group library quote.",
    })) },
    "/data/close-readings/user-0/ABCD1234/reading.json": { text: reading({
      text_status: "pdf_text",
      units: [{ support_status: "located" }, { support_status: "needs_evidence" }],
    }) },
  }).io);
  const note = noteHtml("note-review", "ABCD1234", [{
    cardId: "EC-ABCD1234-0099", page: "4", quote: "Note quote that disk must hide.", claim: "Hidden.",
  }]);
  const model = await trail.loadItem({
    dataDir: "/data", library: userLibrary, itemKey: "ABCD1234", notes: [{ html: note }],
  });
  assert.equal(model.status, "ready");
  assert.equal(model.source, "disk");
  assert.equal(model.textStatus, "pdf_text");
  assert.equal(model.supportStatus, "needs_evidence");
  assert.equal(model.readingFound, true);
  assert.deepEqual(native(model.cards.map((entry) => entry.cardId)), [
    "EC-ABCD1234-0001", "EC-ABCD1234-0003", "EC-ABCD1234-0004",
  ]);
  assert.deepEqual(native(model.cards.map((entry) => entry.slug)), ["alpha-review", "beta-review", "cloud-review"]);
  assert.equal(model.cards[1].supportTier, "abstract");
  assert.equal(model.cards[1].page, null);
  assert.equal(model.cards[1].pageSource, "none");
  assert.equal(model.cards.some((entry) => entry.quote.includes("Deleted") || entry.quote.includes("Note quote") || entry.quote.includes("Group")), false);
  assert.ok(model.warnings.includes("unreadable-line"));
  assert.equal(model.cards.every((entry) => entry.origin === "disk" && entry.partial === false), true);
});

test("a later tombstone hides an earlier copy of the same card", async () => {
  const trail = loadTrail().LiteratureEvidenceTrail.create(memory({
    "/data": { type: "directory" },
    "/data/reviews/user-0/alpha/evidence.jsonl": { text: jsonl(
      card(),
      card({ deleted_at: "2026-03-01T00:00:00.000Z" }),
    ) },
  }).io);
  const model = await trail.loadItem({
    dataDir: "/data", library: userLibrary, itemKey: "ABCD1234", notes: [],
  });
  assert.equal(model.status, "empty");
  assert.equal(model.cards.length, 0);
});

test("falls back to evidence notes only when the item has no active disk card", async () => {
  const html = noteHtml("note-review", "ABCD1234", [
    { cardId: "EC-ABCD1234-0001", page: "12 (approximate)", quote: "A &amp; B &lt;tag&gt;<br>next", claim: "Partial claim." },
    { cardId: "EC-ABCD1234-0002", page: "unavailable", quote: "No page.", claim: "" },
  ]);
  const wrapped = html;
  const other = noteHtml("other-review", "ZZZZZZZZ", [{
    cardId: "EC-ZZZZZZZZ-0001", page: "1", quote: "Other item.", claim: "No.",
  }]);
  const ambiguous = [
    noteHtml("one-review", "ABCD1234", [{ cardId: "EC-ABCD1234-0003", page: "1", quote: "First.", claim: "A." }]),
    "[AI4S-Evidence-Note:v1:two-review:ABCD1234]",
  ].join("\n");
  const trail = loadTrail().LiteratureEvidenceTrail.create(memory({
    "/data": { type: "directory" },
    "/data/close-readings/user-0/ABCD1234/reading.json": { text: reading({
      text_status: "abstract_only", support_status: "located", units: [],
    }) },
  }).io);
  const model = await trail.loadItem({
    dataDir: "/data",
    library: userLibrary,
    itemKey: "ABCD1234",
    notes: [
      { html: wrapped },
      { html: other },
      { html: ambiguous },
      { html: noteHtml("trashed-review", "ABCD1234", [{ cardId: "EC-ABCD1234-0008", page: "1", quote: "Trashed.", claim: "No." }]), trashed: true },
    ],
  });
  assert.equal(model.status, "ready");
  assert.equal(model.source, "notes");
  assert.equal(model.textStatus, "abstract_only");
  assert.equal(model.supportStatus, "located");
  assert.equal(model.cards.length, 2);
  assert.equal(model.cards[0].origin, "zotero_note");
  assert.equal(model.cards[0].partial, true);
  assert.equal(model.cards[0].attachmentKey, null);
  assert.equal(model.cards[0].supportTier, null);
  assert.equal(model.cards[0].page, null);
  assert.equal(model.cards[0].pageLabel, "12");
  assert.equal(model.cards[0].pageSource, "approximate");
  assert.equal(model.cards[0].quote, "A & B <tag>\nnext");
  assert.equal(model.cards[1].pageSource, "none");
  assert.equal(model.cards[1].pageLabel, null);
  assert.equal(model.cards[1].claim, null);
});

test("a missing data directory is unavailable and still surfaces note cards", async () => {
  const trail = loadTrail().LiteratureEvidenceTrail.create(memory({}).io);
  const model = await trail.loadItem({
    dataDir: "/missing",
    library: userLibrary,
    itemKey: "ABCD1234",
    notes: [{ html: noteHtml("note-review", "ABCD1234", [{
      cardId: "EC-ABCD1234-0001", page: "8", quote: "From the note.", claim: "Only the note.",
    }]) }],
  });
  assert.equal(model.status, "unavailable");
  assert.equal(model.unavailableReason, "missing");
  assert.equal(model.source, "notes");
  assert.equal(model.cards[0].quote, "From the note.");
  assert.equal(model.cards[0].page, null);
  assert.equal(model.cards[0].pageSource, null);
  assert.equal(model.cards[0].pageLabel, "8");
});

test("an empty readable directory with no notes reports no evidence", async () => {
  const trail = loadTrail().LiteratureEvidenceTrail.create(memory({
    "/data": { type: "directory", mtimeMs: 2, size: 0 },
  }).io);
  const model = await trail.loadItem({
    dataDir: "/data", library: userLibrary, itemKey: "ABCD1234", notes: [],
  });
  assert.equal(model.status, "empty");
  assert.equal(model.source, "none");
  assert.equal(model.cards.length, 0);
  assert.equal(model.readingFound, false);
});

test("abstract-only close reading is kept when the item has no cards", async () => {
  const trail = loadTrail().LiteratureEvidenceTrail.create(memory({
    "/data": { type: "directory" },
    "/data/close-readings/user-0/ABCD1234/reading.json": { text: reading({ text_status: "abstract_only", units: [] }) },
  }).io);
  const model = await trail.loadItem({
    dataDir: "/data", library: userLibrary, itemKey: "ABCD1234", notes: [],
  });
  assert.equal(model.status, "empty");
  assert.equal(model.textStatus, "abstract_only");
  assert.equal(model.readingFound, true);
  assert.equal(model.supportStatus, null);
});

test("a group library does not read personal-library projects", async () => {
  const trail = loadTrail().LiteratureEvidenceTrail.create(memory({
    "/data": { type: "directory" },
    "/data/reviews/user-0/alpha/evidence.jsonl": { text: jsonl(card({ quote: "Personal." })) },
    "/data/reviews/group-5/alpha/evidence.jsonl": { text: jsonl(card({ quote: "Group." })) },
  }).io);
  const model = await trail.loadItem({
    dataDir: "/data",
    library: { type: "group", ids: [5], aliases: false },
    itemKey: "ABCD1234",
    notes: [],
  });
  assert.deepEqual(native(model.cards.map((entry) => entry.quote)), ["Group."]);
  assert.deepEqual(native(model.libraryDirs), ["group-5"]);
});

test("refuses symlink and oversized evidence files without failing the other project", async () => {
  const { io, writes } = memory({
    "/data": { type: "directory" },
    "/data/reviews/user-0/good/evidence.jsonl": { text: jsonl(card({ quote: "Kept." })) },
    "/data/reviews/user-0/linked/evidence.jsonl": { text: "secret", symlink: true },
    "/data/reviews/user-0/huge/evidence.jsonl": { text: "x", oversized: true, size: 999 },
  });
  const trail = loadTrail().LiteratureEvidenceTrail.create(io);
  const model = await trail.loadItem({
    dataDir: "/data", library: userLibrary, itemKey: "ABCD1234", notes: [],
  });
  assert.deepEqual(native(model.cards.map((entry) => entry.slug)), ["good"]);
  assert.ok(model.warnings.includes("symlink"));
  assert.ok(model.warnings.includes("oversized"));
  assert.deepEqual(writes, []);
});

test("a symlinked data directory is unavailable", async () => {
  const trail = loadTrail().LiteratureEvidenceTrail.create(memory({
    "/data": { type: "directory", symlink: true, text: jsonl(card()) },
  }).io);
  const model = await trail.loadItem({
    dataDir: "/data", library: userLibrary, itemKey: "ABCD1234", notes: [],
  });
  assert.equal(model.status, "unavailable");
  assert.equal(model.unavailableReason, "symlink");
  assert.equal(model.cards.length, 0);
});

test("fingerprint changes when an evidence file changes and ignores unsafe paths", async () => {
  const entries = {
    "/data": { type: "directory", mtimeMs: 1, size: 0 },
    "/data/reviews/user-0/alpha/evidence.jsonl": { text: jsonl(card()), mtimeMs: 10, size: 20 },
  };
  const { io } = memory(entries);
  const trail = loadTrail().LiteratureEvidenceTrail.create(io);
  const first = await trail.fingerprint({ dataDir: "/data", library: userLibrary, itemKey: "ABCD1234" });
  entries["/data/reviews/user-0/alpha/evidence.jsonl"].mtimeMs = 11;
  const second = await trail.fingerprint({ dataDir: "/data", library: userLibrary, itemKey: "ABCD1234" });
  assert.notEqual(first, second);
  assert.equal(await trail.fingerprint({ dataDir: "/missing", library: userLibrary, itemKey: "ABCD1234" }), "missing");
  const escaped = await trail.loadItem({
    dataDir: "/data", library: userLibrary, itemKey: "../etc", notes: [],
  });
  assert.equal(escaped.status, "unavailable");
});

test("the newest close reading wins when personal library aliases both have one", async () => {
  const trail = loadTrail().LiteratureEvidenceTrail.create(memory({
    "/data": { type: "directory" },
    "/data/close-readings/user-0/ABCD1234/reading.json": { text: reading({
      updated_at: "2026-01-01T00:00:00.000Z", support_status: "needs_evidence", text_status: "pdf_text",
    }) },
    "/data/close-readings/user-9/ABCD1234/reading.json": { text: reading({
      updated_at: "2026-06-01T00:00:00.000Z", support_status: "located", text_status: "abstract_only",
    }) },
  }).io);
  const model = await trail.loadItem({
    dataDir: "/data", library: userLibrary, itemKey: "ABCD1234", notes: [],
  });
  assert.equal(model.supportStatus, "located");
  assert.equal(model.textStatus, "abstract_only");
  assert.ok(model.warnings.includes("multiple-readings"));
});

test("desktop adapter reads the data directory and never writes", async () => {
  const { LiteratureDataDir, LiteratureEvidenceTrail } = loadTrail();
  const records = new Map([
    ["/home/me/.local/share/literature-zotero-mcp/reviews/user-0/alpha/evidence.jsonl", jsonl(card({ quote: "Desktop quote." }))],
  ]);
  const calls = [];
  const IOUtils = {
    async exists(path) { return records.has(path) || [...records.keys()].some((key) => key.startsWith(path + "/")); },
    async stat(path) {
      if (records.has(path)) return { type: "regular", size: records.get(path).length, lastModified: 20 };
      return { type: "directory", size: 0, lastModified: 5 };
    },
    async getChildren(path) {
      const prefix = path.endsWith("/") ? path : path + "/";
      const names = new Set();
      for (const key of records.keys()) {
        if (key.startsWith(prefix)) names.add(prefix + key.slice(prefix.length).split("/")[0]);
      }
      return [...names];
    },
    async readUTF8(path) { return records.get(path); },
    async read() { throw new Error("readUTF8 should be used"); },
    async write() { calls.push("write"); throw new Error("wrote"); },
    async makeDirectory() { calls.push("mkdir"); throw new Error("mkdir"); },
  };
  const noteItem = {
    id: 2,
    isNote: () => true,
    getNote: () => noteHtml("note-review", "ABCD1234", [{
      cardId: "EC-ABCD1234-0099", page: "1", quote: "Hidden note.", claim: "No.",
    }]),
  };
  const trashed = { id: 1, deleted: true, isNote: () => true, getNote: () => "<p>trash</p>" };
  const desktop = LiteratureEvidenceTrail.createDesktop({
    Zotero: {
      isWin: false,
      isMac: false,
      Libraries: { get: () => ({ isGroup: () => false }) },
      Items: { get: (id) => (id === 1 ? trashed : noteItem) },
    },
    Services: { env: { get: () => "" }, dirsvc: { get: () => ({ path: "/home/me" }) } },
    Components: { interfaces: { nsIFile: {} }, classes: { "@mozilla.org/file/local;1": { createInstance: () => ({ initWithPath() {}, isSymlink: () => false }) } } },
    IOUtils,
    PathUtils: { join: posix.join, filename: posix.basename },
  });
  assert.equal(desktop.dataDir, LiteratureDataDir.resolve({
    env: () => "", isWin: false, isMac: false, home: "/home/me", join: posix.join,
  }));
  const model = await desktop.loadItem({
    libraryID: 1,
    key: "ABCD1234",
    getNotes: () => [1, 2],
  });
  assert.equal(model.source, "disk");
  assert.equal(model.cards[0].quote, "Desktop quote.");
  assert.equal(model.cards.some((entry) => entry.origin === "zotero_note"), false);
  assert.deepEqual(calls, []);
  const token = await desktop.fingerprint({ libraryID: 1, key: "ABCD1234", getNotes: () => [] });
  assert.match(token, /alpha/);
});

test("desktop adapter uses note fallback when the data directory is a symlink", async () => {
  const desktop = loadTrail().LiteratureEvidenceTrail.createDesktop({
    Zotero: {
      isWin: false,
      isMac: true,
      Libraries: { get: (libraryID) => ({ libraryID, isGroup: () => libraryID !== 1, groupID: 8 }) },
      Groups: { getByLibraryID: () => ({ id: 8 }) },
      Items: { get: () => ({ getNote: () => noteHtml("note-review", "ABCD1234", [{
        cardId: "EC-ABCD1234-0001", page: "2", quote: "Symlink fallback.", claim: "Note.",
      }]) }) },
    },
    Services: {
      env: { get: (key) => (key === "LITERATURE_ZOTERO_MCP_DATA_DIR" ? "/custom" : "") },
      dirsvc: { get: () => ({ path: "/Users/me" }) },
    },
    Components: { interfaces: { nsIFile: {} }, classes: { "@mozilla.org/file/local;1": { createInstance: () => ({ initWithPath() {}, isSymlink: () => true }) } } },
    IOUtils: {
      async exists() { throw new Error("exists should not run after a symlink refusal"); },
      async stat() { throw new Error("stat should not run"); },
      async getChildren() { return []; },
      async readUTF8() { return ""; },
      async write() { throw new Error("wrote"); },
    },
    PathUtils: { join: posix.join, filename: posix.basename },
  });
  assert.equal(desktop.dataDir, "/custom");
  const model = await desktop.loadItem({
    libraryID: 1, key: "ABCD1234", getNotes: () => [4],
  });
  assert.equal(model.status, "unavailable");
  assert.equal(model.unavailableReason, "symlink");
  assert.equal(model.cards[0].quote, "Symlink fallback.");
  const group = await desktop.loadItem({
    libraryID: 9, key: "ABCD1234", getNotes: () => [],
  });
  assert.equal(group.unavailableReason, "symlink");
});

test("the jobs channel uses LiteratureDataDir.resolve when that script is loaded", async () => {
  let root;
  const scope = vm.createContext({
    LiteratureDataDir: { resolve: () => "/sentinel" },
  });
  vm.runInContext(source("src/ai-summaries.js"), scope, { filename: "ai-summaries.js" });
  vm.runInContext(source("src/plugin-channel.js"), scope, { filename: "plugin-channel.js" });
  const channel = scope.LiteraturePluginChannel.createDesktop({
    Zotero: { isWin: false, isMac: true, getMainWindow: () => ({}), logError() {} },
    Services: {
      env: { get: () => "" },
      dirsvc: { get: () => ({ path: "/test-home" }) },
      uuid: { generateUUID: () => "{00000000-0000-4000-8000-000000000000}" },
      prompt: { confirm: () => true },
    },
    Components: { interfaces: { nsIFile: {} }, classes: { "@mozilla.org/file/local;1": { createInstance: () => ({ initWithPath() {}, isSymlink: () => false }) } } },
    IOUtils: {
      async makeDirectory(path) { root = path; },
      async stat() { return { type: "directory", size: 0 }; },
      async exists() { return false; },
      async getChildren() { return []; },
      async readJSON() { return null; },
      async writeJSON() {},
      async setPermissions() {},
      async move() {},
      async remove() {},
    },
    PathUtils: { join: posix.join, filename: posix.basename },
    schedule: () => 1,
    cancel() {},
  });
  await channel.start();
  assert.equal(root, "/sentinel/plugin-jobs");
  await channel.stop();
});
