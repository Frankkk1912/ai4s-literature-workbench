/*
 * Zotero "Find Available PDF" executor for workbench find-pdf jobs.
 *
 * This runs the user's own Zotero resolver stack inside Zotero Desktop:
 * Zotero.Attachments.addAvailableFile uses the built-in DOI/URL/OA resolvers,
 * the user-configured extensions.zotero.findPDFs.resolvers, and whatever
 * institutional proxy or subscriptions the user's Zotero already has. The
 * workbench never configures, documents, or ships any resolver itself, and it
 * never embeds a credential or a shadow-library address. Items are looked up
 * in the user library and any open group library, one key at a time; a failed
 * item never aborts the rest of the batch.
 *
 * "var" so Services.scriptloader.loadSubScript attaches the export to the
 * caller's scope; assigning to globalThis would miss the scope and crash startup.
 */
// eslint-disable-next-line no-unused-vars -- this var IS the module export
var LiteratureFindPdf = (function () {
  "use strict";

  const ZOTERO_KEY = /^[A-Z0-9]{8}$/;
  const MAX_KEYS = 50;
  const CONFIRM_TITLE = "Zotero Find Available PDF (workbench)";

  function confirmText(itemKeys) {
    return "Look up available PDF files for " + itemKeys.length + " selected Zotero item(s) "
      + "using Zotero's own Find Available PDF (your resolvers, proxy, and subscriptions)? "
      + "Zotero will download and attach whatever it can find.";
  }

  /**
   * Builds a found receipt. PDFs land in Zotero storage; when the attachment
   * can report its absolute path we include it, otherwise we say so explicitly.
   */
  function foundAttachmentResult(itemKey, attachment, deps) {
    const entry = { item_key: itemKey, status: "found", attachment_key: attachment.key };
    let path = null;
    try {
      if (typeof deps.getFilePath === "function") path = deps.getFilePath(attachment);
      else if (attachment && typeof attachment.getFilePath === "function") path = attachment.getFilePath();
    } catch { path = null; }
    if (typeof path === "string" && path.length > 0) {
      entry.storage_path = path;
      entry.path_applied = true;
    } else {
      entry.path_applied = false;
      entry.path_skipped_reason = "addon-path-unavailable";
    }
    return entry;
  }

  /**
   * Runs the batch against injected Zotero bindings. Returns per-item results:
   * found (with the new attachment key), not_found, skipped (Zotero's own
   * eligibility check, for example an existing file attachment), or failed.
   * A global setup error (bad payload) rejects; per-item errors are reported.
   */
  async function execute(itemKeys, deps) {
    if (!Array.isArray(itemKeys) || itemKeys.length < 1 || itemKeys.length > MAX_KEYS
      || itemKeys.some((key) => typeof key !== "string" || !ZOTERO_KEY.test(key))) {
      throw new Error("Invalid find-pdf item keys.");
    }
    return executeTargets(itemKeys.map((key) => ({ key })), deps);
  }

  async function executeTargets(targets, deps) {
    if (!deps || typeof deps.resolveItem !== "function" || typeof deps.findAvailableFile !== "function") {
      throw new Error("Find Available PDF is not available in this channel build.");
    }
    const items = [];
    for (const { key, libraryID } of targets) {
      if (deps.shouldContinue && !deps.shouldContinue()) break;
      let item = null;
      try { item = deps.resolveItem(key, libraryID); }
      catch { item = null; }
      if (!item) {
        items.push({ item_key: key, status: "failed", error: "Item " + key + " is not present in this Zotero library." });
      }
      else {
        try {
          if (typeof deps.canFindFileForItem === "function" && !deps.canFindFileForItem(item)) {
            items.push({ item_key: key, status: "skipped", error: "Zotero will not look up a file for this item (for example it already has one)." });
          }
          else {
            const attachment = await deps.findAvailableFile(item);
            if (attachment && typeof attachment.key === "string") {
              items.push(foundAttachmentResult(key, attachment, deps));
            } else {
              items.push({ item_key: key, status: "not_found" });
            }
          }
        }
        catch (error) {
          items.push({ item_key: key, status: "failed", error: (error && error.message) || String(error) });
        }
      }
      if (typeof deps.onProgress === "function") {
        try { await deps.onProgress(items.slice()); } catch { /* progress is best-effort */ }
      }
    }
    return items;
  }

  /** Bind the pure executor to a live Zotero 7 desktop. */
  function createDesktop({ Zotero, log }) {
    function resolveItem(key, libraryID) {
      if (libraryID !== undefined) return Zotero.Items.getByLibraryAndKey(libraryID, key);
      // Exact keys may live in the user library or any open group library;
      // only regular items are ever eligible for Find Available PDF.
      const userItem = Zotero.Items.getByLibraryAndKey(Zotero.Libraries.userLibraryID, key);
      if (userItem) return userItem;
      for (const group of Zotero.Groups.getAll()) {
        const groupItem = Zotero.Items.getByLibraryAndKey(group.libraryID, key);
        if (groupItem) return groupItem;
      }
      return null;
    }
    function bindings(hooks) {
      return {
        resolveItem,
        // Zotero 7 API: Zotero.Attachments.canFindFileForItem / addAvailableFile.
        canFindFileForItem: (item) => Zotero.Attachments.canFindFileForItem(item),
        findAvailableFile: (item) => Zotero.Attachments.addAvailableFile(item),
        getFilePath: (attachment) => {
          if (!attachment) return null;
          if (typeof attachment.getFilePath === "function") return attachment.getFilePath();
          if (Zotero.Attachments && typeof Zotero.Attachments.getFilePath === "function") {
            return Zotero.Attachments.getFilePath(attachment);
          }
          return null;
        },
        onProgress: hooks && hooks.onProgress,
        shouldContinue: hooks && hooks.shouldContinue,
        log,
      };
    }
    return Object.freeze({
      CONFIRM_TITLE,
      confirmText,
      execute: (itemKeys, hooks) => execute(itemKeys, bindings(hooks)),
      executeSelection(targets, hooks) {
        if (!Array.isArray(targets) || targets.length < 1 || targets.length > MAX_KEYS
          || targets.some(({ libraryID, key }) => !Number.isInteger(libraryID) || libraryID < 1 || !ZOTERO_KEY.test(key))) {
          throw new Error("Invalid Find Available PDF selection.");
        }
        return executeTargets(targets, bindings(hooks));
      },
    });
  }

  return Object.freeze({ CONFIRM_TITLE, MAX_KEYS, confirmText, execute, createDesktop });
})();
