/*
 * Open the PDF attachment for one evidence card in Zotero Reader.
 *
 * Zotero.Reader.open(itemID, location) takes a 0-based pageIndex as the
 * second argument (Zotero 7 through current main). card.page is the 1-based
 * physical page, so the index is card.page - 1. Page 1 must still pass
 * { pageIndex: 0 }. Approximate pages, missing pages, and cards with no
 * attachment open nothing or open without a jump. Abstract-only cards never
 * open. This module does not write.
 *
 * "var" so Services.scriptloader.loadSubScript attaches the export to the
 * caller's scope; assigning to globalThis would miss the scope and crash startup.
 */
// eslint-disable-next-line no-unused-vars -- this var IS the module export
var LiteratureEvidenceReader = (function () {
  "use strict";

  function plan(card) {
    if (!card || typeof card !== "object") return { action: "disabled", reason: "missing" };
    if (card.supportTier === "abstract" || card.textStatus === "abstract_only") {
      return { action: "disabled", reason: "abstract-only" };
    }
    if (typeof card.attachmentKey !== "string" || !card.attachmentKey) {
      return { action: "disabled", reason: "no-attachment" };
    }
    const exact = card.pageSource === "exact" && Number.isInteger(card.page) && card.page >= 1;
    if (!exact) return { action: "open", attachmentKey: card.attachmentKey, pageIndex: null };
    return { action: "open", attachmentKey: card.attachmentKey, pageIndex: card.page - 1 };
  }

  async function open(card, deps) {
    const decision = plan(card);
    if (decision.action !== "open") return decision;
    if (!deps || typeof deps.readerOpen !== "function" || typeof deps.attachmentByKey !== "function") {
      return { action: "disabled", reason: "unavailable" };
    }
    let attachment = null;
    try { attachment = deps.attachmentByKey(decision.attachmentKey); }
    catch { attachment = null; }
    if (!attachment || !Number.isInteger(attachment.id)) {
      return { action: "disabled", reason: "missing-attachment" };
    }
    try {
      if (decision.pageIndex === null) await deps.readerOpen(attachment.id);
      else await deps.readerOpen(attachment.id, { pageIndex: decision.pageIndex });
    }
    catch (error) {
      return {
        action: "disabled",
        reason: "unavailable",
        error: error && error.message ? error.message : String(error),
      };
    }
    return { action: "opened", attachmentId: attachment.id, pageIndex: decision.pageIndex };
  }

  function createDesktop({ Zotero }) {
    function attachmentByKey(item, key) {
      if (!item || !Zotero || !Zotero.Items || typeof Zotero.Items.getByLibraryAndKey !== "function") return null;
      const attachment = Zotero.Items.getByLibraryAndKey(item.libraryID, key);
      if (!attachment) return null;
      const pdf = typeof attachment.isPDFAttachment === "function"
        ? attachment.isPDFAttachment()
        : attachment.attachmentContentType === "application/pdf";
      return pdf ? attachment : null;
    }
    function readerOpen(id, location) {
      if (!Zotero || !Zotero.Reader || typeof Zotero.Reader.open !== "function") {
        const error = new Error("Zotero Reader is not available.");
        error.code = "unavailable";
        throw error;
      }
      if (location === undefined) return Zotero.Reader.open(id);
      return Zotero.Reader.open(id, location);
    }
    return Object.freeze({
      plan,
      open(card, item) {
        return open(card, {
          attachmentByKey: (key) => attachmentByKey(item, key),
          readerOpen,
        });
      },
    });
  }

  return Object.freeze({ plan, open, createDesktop });
})();
