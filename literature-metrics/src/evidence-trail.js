/*
 * Read-only evidence trail for one Zotero item.
 *
 * Disk is authoritative: <dataDir>/reviews/<lib>-<id>/<slug>/evidence.jsonl,
 * with <dataDir>/close-readings/<lib>-<id>/<itemKey>/reading.json supplementary.
 * Soft-deleted cards (deleted_at) are skipped. Zotero child notes that carry
 * [AI4S-Evidence-Note:v1:…] are parsed only when the data directory cannot be
 * read or has no active card for this item. Those note cards are marked
 * partial. This module has no write API.
 *
 * "var" so Services.scriptloader.loadSubScript attaches the export to the
 * caller's scope; assigning to globalThis would miss the scope and crash startup.
 */
// eslint-disable-next-line no-unused-vars -- this var IS the module export
var LiteratureEvidenceTrail = (function () {
  "use strict";

  const ITEM_KEY = /^[A-Z0-9]{1,16}$/;
  const SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
  const LIBRARY_DIR = /^(user|group)-(\d+)$/;
  const CARD_ID = /^EC-([A-Z0-9]+)-(\d{4})$/;
  const ATTACHMENT_KEY = /^[A-Z0-9]{1,16}$/;
  const MAX_EVIDENCE_BYTES = 8 * 1024 * 1024;
  const TEXT_STATUS = new Set(["full_text", "pdf_text", "abstract_only", "annotations_only", "no_text"]);

  function warn(warnings, code) {
    if (!warnings.includes(code)) warnings.push(code);
  }

  function inside(root, target) {
    if (typeof root !== "string" || typeof target !== "string") return false;
    const sep = root.indexOf("\\") >= 0 && root.indexOf("/") < 0 ? "\\" : "/";
    const prefix = root.endsWith(sep) ? root : root + sep;
    return target === root || target.startsWith(prefix);
  }

  function sortDirs(names) {
    return names.slice().sort((left, right) => {
      const leftId = Number(left.split("-")[1]);
      const rightId = Number(right.split("-")[1]);
      return leftId - rightId || left.localeCompare(right, "en");
    });
  }

  function emptyModel(dataDir, extras) {
    return {
      status: "empty",
      unavailableReason: null,
      source: "none",
      dataDir: dataDir || "",
      libraryDirs: [],
      textStatus: null,
      supportStatus: null,
      readingFound: false,
      warnings: [],
      cards: [],
      ...extras,
    };
  }

  function decodeText(value) {
    return String(value)
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/<[^>]+>/g, "")
      .replace(/&nbsp;/g, " ")
      .replace(/&quot;/g, "\"")
      .replace(/&#39;|&apos;/g, "'")
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/&amp;/g, "&")
      .trim();
  }

  function noteField(chunk, label) {
    const match = chunk.match(new RegExp("<strong>\\s*" + label + ":\\s*<\\/strong>\\s*([\\s\\S]*?)<\\/p>", "i"));
    if (!match) return null;
    const text = decodeText(match[1]);
    return text || null;
  }

  function parseNotePage(raw) {
    if (!raw) return { page: null, pageLabel: null, pageSource: null };
    if (raw.toLowerCase() === "unavailable") return { page: null, pageLabel: null, pageSource: "none" };
    const approximate = raw.match(/^(.*?)\s+\(approximate\)\s*$/i);
    if (approximate) {
      const label = approximate[1].trim();
      return { page: null, pageLabel: label || null, pageSource: "approximate" };
    }
    return { page: null, pageLabel: raw, pageSource: null };
  }

  function parseNoteHtml(html, itemKey) {
    if (typeof html !== "string" || !html || !ITEM_KEY.test(itemKey)) return [];
    const markers = [...html.matchAll(/\[AI4S-Evidence-Note:v1:([a-z0-9]+(?:-[a-z0-9]+)*):([A-Z0-9]+)\]/g)];
    const matched = markers.filter((match) => match[2] === itemKey && match[1].length <= 100 && SLUG.test(match[1]));
    const slugs = new Set(matched.map((match) => match[1]));
    if (slugs.size !== 1) return [];
    const slug = [...slugs][0];
    const indexes = [];
    const cardRe = /\[AI4S-Evidence-Card:v1:(EC-[A-Z0-9]+-\d{4})\]/g;
    let found;
    while ((found = cardRe.exec(html))) indexes.push({ id: found[1], at: found.index, end: cardRe.lastIndex });
    const cards = [];
    const seen = new Set();
    for (let index = 0; index < indexes.length; index += 1) {
      const entry = indexes[index];
      if (seen.has(entry.id)) continue;
      if (!entry.id.startsWith("EC-" + itemKey + "-") || entry.id.endsWith("-0000")) continue;
      const chunk = html.slice(entry.end, index + 1 < indexes.length ? indexes[index + 1].at : html.length);
      const quote = noteField(chunk, "Quote");
      if (!quote) continue;
      const page = parseNotePage(noteField(chunk, "Page"));
      const claim = noteField(chunk, "Claim");
      seen.add(entry.id);
      cards.push({
        cardId: entry.id,
        itemKey,
        slug,
        quote,
        claim,
        page: page.page,
        pageLabel: page.pageLabel,
        pageSource: page.pageSource,
        supportTier: null,
        attachmentKey: null,
        origin: "zotero_note",
        partial: true,
      });
    }
    return cards;
  }

  function notesForItem(notes, itemKey) {
    if (!Array.isArray(notes)) return [];
    const cards = [];
    const seen = new Set();
    for (const note of notes) {
      if (!note || note.trashed || typeof note.html !== "string") continue;
      for (const card of parseNoteHtml(note.html, itemKey)) {
        const key = card.slug + ":" + card.cardId;
        if (seen.has(key)) continue;
        seen.add(key);
        cards.push(card);
      }
    }
    cards.sort((left, right) => left.slug.localeCompare(right.slug, "en") || left.cardId.localeCompare(right.cardId, "en"));
    return cards;
  }

  function attachmentKey(value) {
    if (value == null) return null;
    return typeof value === "string" && ATTACHMENT_KEY.test(value) ? value : null;
  }

  function pageLabel(value) {
    if (value == null) return null;
    return typeof value === "string" && value.trim() ? value : null;
  }

  function parseDiskLine(line, itemKey) {
    let value;
    try { value = JSON.parse(line); }
    catch { return { skip: "unreadable" }; }
    if (!value || typeof value !== "object" || Array.isArray(value)) return { skip: "unreadable" };
    const cardId = typeof value.card_id === "string" ? value.card_id : "";
    const idMatch = CARD_ID.exec(cardId);
    if (!idMatch || idMatch[1] !== itemKey || idMatch[2] === "0000") {
      if (value.item_key === itemKey) return { skip: "unreadable" };
      return { skip: "other-item" };
    }
    if (value.deleted_at) return { skip: "deleted", cardId };
    if (value.item_key !== itemKey) return { skip: "other-item" };
    if (typeof value.quote !== "string" || !/\S/.test(value.quote)) return { skip: "unreadable", cardId };
    if (value.page_source !== "exact" && value.page_source !== "approximate" && value.page_source !== "none") {
      return { skip: "unreadable", cardId };
    }
    if (value.support_tier !== undefined && value.support_tier !== "full_text" && value.support_tier !== "abstract") {
      return { skip: "unreadable", cardId };
    }
    const page = value.page === null || value.page === undefined ? null : value.page;
    if (page !== null && (!Number.isInteger(page) || page < 1)) return { skip: "unreadable", cardId };
    const label = pageLabel(value.page_label);
    if (value.page_source === "none" && (page !== null || label !== null)) return { skip: "unreadable", cardId };
    if (value.page_source === "exact" && (page === null || attachmentKey(value.attachment_key) === null)) {
      return { skip: "unreadable", cardId };
    }
    const claim = typeof value.claim === "string" && /\S/.test(value.claim) ? value.claim : null;
    return {
      card: {
        cardId,
        itemKey,
        quote: value.quote,
        claim,
        page,
        pageLabel: label,
        pageSource: value.page_source,
        supportTier: value.support_tier === "abstract" || value.support_tier === "full_text" ? value.support_tier : null,
        attachmentKey: attachmentKey(value.attachment_key),
        origin: "disk",
        partial: false,
      },
    };
  }

  function parseEvidenceJsonl(text, itemKey, slug, warnings) {
    const byId = new Map();
    const body = String(text).replace(/^\uFEFF/, "");
    for (const line of body.split("\n")) {
      if (!line.trim()) continue;
      const parsed = parseDiskLine(line, itemKey);
      if (parsed.skip === "other-item") continue;
      if (parsed.skip === "deleted") {
        if (parsed.cardId) byId.set(parsed.cardId, null);
        continue;
      }
      if (parsed.skip) {
        warn(warnings, "unreadable-line");
        continue;
      }
      byId.set(parsed.card.cardId, { ...parsed.card, slug });
    }
    return [...byId.values()].filter(Boolean);
  }

  function parseReading(text, itemKey, warnings) {
    let data;
    try { data = JSON.parse(String(text).replace(/^\uFEFF/, "")); }
    catch {
      warn(warnings, "invalid-reading");
      return null;
    }
    if (!data || typeof data !== "object" || Array.isArray(data)) {
      warn(warnings, "invalid-reading");
      return null;
    }
    if (typeof data.item_key === "string" && data.item_key !== itemKey) {
      warn(warnings, "wrong-item-reading");
      return null;
    }
    const textStatus = TEXT_STATUS.has(data.text_status) ? data.text_status : null;
    let supportStatus = data.support_status === "located" || data.support_status === "needs_evidence"
      ? data.support_status : null;
    if (!supportStatus && Array.isArray(data.units)) {
      let located = false;
      for (const unit of data.units) {
        if (!unit || typeof unit !== "object") continue;
        if (unit.support_status === "needs_evidence") {
          supportStatus = "needs_evidence";
          break;
        }
        if (unit.support_status === "located") located = true;
      }
      if (!supportStatus && located) supportStatus = "located";
    }
    if (!textStatus && !supportStatus) {
      warn(warnings, "invalid-reading");
      return null;
    }
    return {
      textStatus,
      supportStatus,
      updatedAt: typeof data.updated_at === "string" ? data.updated_at : "",
    };
  }

  function preferReading(current, next) {
    if (!current) return next;
    const nextTime = Date.parse(next.updatedAt || "");
    const currentTime = Date.parse(current.updatedAt || "");
    if (Number.isFinite(nextTime) && (!Number.isFinite(currentTime) || nextTime > currentTime)) return next;
    return current;
  }

  function create(io) {
    if (!io || typeof io.join !== "function" || typeof io.list !== "function"
      || typeof io.readText !== "function" || typeof io.stat !== "function") {
      throw new Error("Evidence trail needs a read-only file interface.");
    }

    async function readMaybe(dataDir, target, warnings) {
      if (!inside(dataDir, target)) {
        warn(warnings, "unsafe-path");
        return null;
      }
      try {
        return await io.readText(target);
      }
      catch (error) {
        const code = error && error.code;
        if (code === "oversized") warn(warnings, "oversized");
        else if (code === "symlink") warn(warnings, "symlink");
        else warn(warnings, "unreadable-file");
        return null;
      }
    }

    async function libraryDirNames(dataDir, library, warnings) {
      const type = library && library.type === "group" ? "group" : "user";
      const names = new Set();
      const ids = library && Array.isArray(library.ids) ? library.ids : [];
      for (const id of ids) {
        if (Number.isInteger(id) && id >= 0 && (type === "user" || id > 0)) names.add(type + "-" + id);
      }
      if (type === "user" && (!library || library.aliases !== false)) {
        if (!names.has("user-0")) names.add("user-0");
        for (const rootName of ["reviews", "close-readings"]) {
          let listed = null;
          try { listed = await io.list(io.join(dataDir, rootName)); }
          catch { warn(warnings, "unreadable-file"); continue; }
          if (!listed) continue;
          for (const name of listed) {
            const match = LIBRARY_DIR.exec(name);
            if (match && match[1] === "user") names.add(name);
          }
        }
      }
      return sortDirs([...names]);
    }

    function withNoteFallback(model, notes, itemKey, useNotes) {
      if (!useNotes) return model;
      const cards = notesForItem(notes, itemKey);
      if (!cards.length) return model;
      return {
        ...model,
        status: model.status === "unavailable" ? "unavailable" : "ready",
        source: "notes",
        cards,
      };
    }

    async function loadItem({ dataDir, library, itemKey, notes }) {
      const warnings = [];
      if (typeof dataDir !== "string" || !dataDir || !ITEM_KEY.test(itemKey || "")) {
        return emptyModel(dataDir, { status: "unavailable", unavailableReason: "unreadable", warnings: ["unreadable-file"] });
      }
      let root;
      try { root = await io.stat(dataDir); }
      catch (error) {
        const reason = error && error.code === "symlink" ? "symlink" : "unreadable";
        warn(warnings, reason === "symlink" ? "symlink" : "unreadable-file");
        return withNoteFallback(emptyModel(dataDir, {
          status: "unavailable", unavailableReason: reason, warnings,
        }), notes, itemKey, true);
      }
      if (!root) {
        return withNoteFallback(emptyModel(dataDir, {
          status: "unavailable", unavailableReason: "missing", warnings,
        }), notes, itemKey, true);
      }
      if (root.type !== "directory") {
        return withNoteFallback(emptyModel(dataDir, {
          status: "unavailable", unavailableReason: "not-directory", warnings,
        }), notes, itemKey, true);
      }
      if (library && library.type === "group" && (!Array.isArray(library.ids) || !library.ids.some((id) => Number.isInteger(id) && id > 0))) {
        warn(warnings, "unknown-library");
        return withNoteFallback(emptyModel(dataDir, {
          status: "unavailable", unavailableReason: "unknown-library", warnings,
        }), notes, itemKey, true);
      }

      const libraryDirs = await libraryDirNames(dataDir, library, warnings);
      const cards = [];
      let reading = null;
      let sawReading = false;
      for (const dirName of libraryDirs) {
        if (!LIBRARY_DIR.test(dirName)) continue;
        let projects = null;
        try { projects = await io.list(io.join(dataDir, "reviews", dirName)); }
        catch { warn(warnings, "unreadable-file"); projects = null; }
        for (const slug of projects || []) {
          if (!SLUG.test(slug) || slug.length > 100) continue;
          const text = await readMaybe(dataDir, io.join(dataDir, "reviews", dirName, slug, "evidence.jsonl"), warnings);
          if (typeof text !== "string") continue;
          cards.push(...parseEvidenceJsonl(text, itemKey, slug, warnings));
        }
        const readingText = await readMaybe(
          dataDir, io.join(dataDir, "close-readings", dirName, itemKey, "reading.json"), warnings,
        );
        if (typeof readingText !== "string") continue;
        const parsed = parseReading(readingText, itemKey, warnings);
        if (!parsed) continue;
        if (reading) sawReading = true;
        reading = preferReading(reading, parsed);
      }
      if (sawReading) warn(warnings, "multiple-readings");
      cards.sort((left, right) => left.slug.localeCompare(right.slug, "en") || left.cardId.localeCompare(right.cardId, "en"));
      const model = {
        status: cards.length ? "ready" : "empty",
        unavailableReason: null,
        source: cards.length ? "disk" : "none",
        dataDir,
        libraryDirs,
        textStatus: reading ? reading.textStatus : null,
        supportStatus: reading ? reading.supportStatus : null,
        readingFound: !!reading,
        warnings,
        cards,
      };
      if (cards.length) return model;
      return withNoteFallback(model, notes, itemKey, true);
    }

    async function fingerprint({ dataDir, library, itemKey }) {
      try {
        if (typeof dataDir !== "string" || !dataDir || !ITEM_KEY.test(itemKey || "")) return "unreadable";
        const root = await io.stat(dataDir);
        if (!root) return "missing";
        if (root.type !== "directory") return "not-directory:" + root.type;
        const warnings = [];
        const dirs = await libraryDirNames(dataDir, library || { type: "user", aliases: true }, warnings);
        const parts = ["root:" + root.mtimeMs + ":" + root.size];
        for (const dirName of dirs) {
          let projects = null;
          try { projects = await io.list(io.join(dataDir, "reviews", dirName)); }
          catch { projects = ["unreadable"]; }
          const slugs = (projects || []).filter((name) => SLUG.test(name) && name.length <= 100).sort();
          parts.push("projects:" + dirName + ":" + slugs.join(","));
          for (const slug of slugs) {
            let info = null;
            try { info = await io.stat(io.join(dataDir, "reviews", dirName, slug, "evidence.jsonl")); }
            catch { info = { mtimeMs: "err", size: "err" }; }
            parts.push("e:" + dirName + ":" + slug + ":" + (info ? info.mtimeMs + ":" + info.size : "-"));
          }
          let readingInfo = null;
          try { readingInfo = await io.stat(io.join(dataDir, "close-readings", dirName, itemKey, "reading.json")); }
          catch { readingInfo = { mtimeMs: "err", size: "err" }; }
          parts.push("r:" + dirName + ":" + (readingInfo ? readingInfo.mtimeMs + ":" + readingInfo.size : "-"));
        }
        return parts.join("|");
      }
      catch (error) {
        return error && error.code === "symlink" ? "symlink" : "unreadable";
      }
    }

    return Object.freeze({ loadItem, fingerprint });
  }

  function refuseSymlink(Components, target) {
    try {
      const file = Components.classes["@mozilla.org/file/local;1"].createInstance(Components.interfaces.nsIFile);
      file.initWithPath(target);
      if (file.isSymlink()) {
        const error = new Error("Unsafe evidence symlink.");
        error.code = "symlink";
        throw error;
      }
    }
    catch (error) {
      if (error && error.code === "symlink") throw error;
    }
  }

  function createDesktop({ Zotero, Services, Components, IOUtils, PathUtils }) {
    const env = (key) => Services.env.get(key);
    const home = Services.dirsvc.get("Home", Components.interfaces.nsIFile).path;
    const join = PathUtils.join.bind(PathUtils);
    if (typeof LiteratureDataDir === "undefined" || !LiteratureDataDir || typeof LiteratureDataDir.resolve !== "function") {
      throw new Error("LiteratureDataDir is not loaded.");
    }
    const dataDir = LiteratureDataDir.resolve({
      env, isWin: !!Zotero.isWin, isMac: !!Zotero.isMac, home, join,
    });

    async function stat(target) {
      refuseSymlink(Components, target);
      if (!(await IOUtils.exists(target))) return null;
      const info = await IOUtils.stat(target);
      const modified = info.lastModified != null ? info.lastModified : info.lastModifiedMs;
      return { type: info.type, size: info.size, mtimeMs: Number(modified || 0) };
    }

    const io = {
      join,
      async list(dir) {
        const info = await stat(dir);
        if (!info) return null;
        if (info.type !== "directory") {
          const error = new Error("Unsafe evidence directory.");
          error.code = "unreadable";
          throw error;
        }
        const children = await IOUtils.getChildren(dir);
        return children.map((entry) => PathUtils.filename(entry));
      },
      async readText(target) {
        const info = await stat(target);
        if (!info) return null;
        if (info.type !== "regular") {
          const error = new Error("Unsafe evidence file.");
          error.code = "unreadable";
          throw error;
        }
        if (info.size > MAX_EVIDENCE_BYTES) {
          const error = new Error("Evidence file is too large.");
          error.code = "oversized";
          throw error;
        }
        if (typeof IOUtils.readUTF8 === "function") return IOUtils.readUTF8(target);
        const bytes = await IOUtils.read(target);
        return new TextDecoder("utf-8").decode(bytes);
      },
      stat,
    };
    const reader = create(io);

    function libraryFor(item) {
      const libraryID = item && item.libraryID;
      const library = Zotero.Libraries && typeof Zotero.Libraries.get === "function" ? Zotero.Libraries.get(libraryID) : null;
      const isGroup = !!(library && (
        (typeof library.isGroup === "function" && library.isGroup())
        || library.libraryType === "group"
      ));
      if (!isGroup) return { type: "user", ids: [0], aliases: true };
      let groupID = library && Number.isInteger(library.groupID) ? library.groupID : null;
      if (groupID == null && Zotero.Groups && typeof Zotero.Groups.getByLibraryID === "function") {
        const group = Zotero.Groups.getByLibraryID(libraryID);
        if (group && Number.isInteger(group.id)) groupID = group.id;
      }
      return { type: "group", ids: Number.isInteger(groupID) ? [groupID] : [], aliases: false };
    }

    function notesFromItem(item) {
      if (!item || typeof item.getNotes !== "function" || !Zotero.Items) return [];
      let ids = [];
      try { ids = item.getNotes(false) || []; }
      catch { return []; }
      const notes = [];
      for (const id of ids) {
        let note = null;
        try {
          if (typeof id === "number" && typeof Zotero.Items.get === "function") note = Zotero.Items.get(id);
          else if (typeof id === "string" && typeof Zotero.Items.getByLibraryAndKey === "function") {
            note = Zotero.Items.getByLibraryAndKey(item.libraryID, id);
          }
        }
        catch { continue; }
        if (!note) continue;
        let trashed = false;
        try {
          trashed = !!(note.deleted || (typeof note.isInTrash === "function" && note.isInTrash()));
        }
        catch { trashed = false; }
        let html = "";
        try { html = typeof note.getNote === "function" ? note.getNote() : ""; }
        catch { html = ""; }
        if (typeof html === "string" && html) notes.push({ html, trashed });
      }
      return notes;
    }

    function contextFor(item) {
      return {
        dataDir,
        library: libraryFor(item),
        itemKey: item && typeof item.key === "string" ? item.key : "",
        notes: notesFromItem(item),
      };
    }

    return Object.freeze({
      dataDir,
      loadItem(item) { return reader.loadItem(contextFor(item)); },
      fingerprint(item) {
        const context = contextFor(item);
        return reader.fingerprint({ dataDir: context.dataDir, library: context.library, itemKey: context.itemKey });
      },
    });
  }

  return Object.freeze({
    create,
    createDesktop,
    parseNoteHtml,
    MAX_EVIDENCE_BYTES,
  });
})();
