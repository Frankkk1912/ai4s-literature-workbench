/*
 * Read-only Evidence section in the Zotero item pane.
 *
 * Registers through Zotero.ItemPaneManager when that API exists (Zotero 7 and
 * later). If registration is missing or rejected, the section stays hidden and
 * the rest of the add-on keeps running. The section never writes.
 *
 * Header and sidenav labels use Fluent ids. Body copy uses the same zh/en
 * split, chosen from Zotero.locale, so the tests can render without Fluent.
 *
 * "var" so Services.scriptloader.loadSubScript attaches the export to the
 * caller's scope; assigning to globalThis would miss the scope and crash startup.
 */
// eslint-disable-next-line no-unused-vars -- this var IS the module export
var LiteratureEvidencePane = (function () {
  "use strict";

  const PANE_ID = "evidence-trail";
  const PLUGIN_ID = "literature-metrics@frank-ai4s.local";
  const HEADER_L10N_ID = "literature-metrics-evidence-header";
  const SIDENAV_L10N_ID = "literature-metrics-evidence-sidenav";
  // Shipped in the XPI. chrome://zotero/skin/*/universal/book.svg is not in Zotero 10.
  const HEADER_ICON = "icons/16/evidence.svg";
  const SIDENAV_ICON = "icons/20/evidence.svg";
  const XHTML_NS = "http://www.w3.org/1999/xhtml";
  const POLL_MS = 2000;

  const STRINGS = {
    en: {
      loading: "Loading evidence…",
      refresh: "Refresh",
      unavailable: "The evidence directory could not be read.",
      missing: "No evidence directory yet.",
      noEvidence: "This item has no evidence cards yet.",
      abstractEmpty: "Abstract only, and there are no evidence cards yet.",
      abstractBanner: "Abstract only",
      fromNote: "From a Zotero note. Fields may be incomplete.",
      skipped: "Some evidence files were skipped.",
      fullText: "Full text",
      abstract: "Abstract only",
      annotationsOnly: "Annotations only",
      noText: "No readable text",
      exact: "Exact page",
      approximate: "Approximate page",
      noPage: "No page number",
      pageUnknown: "Page not recorded",
      located: "Source located",
      needsEvidence: "Still needs evidence",
      page: "p. {page} ({label})",
      pageOnly: "p. {page}",
      pageLabel: "p. {label}",
      openExact: "Open the PDF at this page.",
      openAttachment: "Open the PDF without jumping to a page.",
      abstractJump: "Abstract-only cards do not open a PDF page.",
      noAttachment: "This card has no PDF attachment.",
      readerUnavailable: "Zotero Reader could not open this attachment.",
    },
    zh: {
      loading: "正在读取证据…",
      refresh: "刷新",
      unavailable: "证据目录无法读取。",
      missing: "还没有证据目录。",
      noEvidence: "这条文献还没有证据卡。",
      abstractEmpty: "仅有摘要，还没有证据卡。",
      abstractBanner: "仅有摘要",
      fromNote: "来自 Zotero 笔记，字段可能不完整。",
      skipped: "有的证据文件被跳过了。",
      fullText: "全文",
      abstract: "仅有摘要",
      annotationsOnly: "仅有批注",
      noText: "没有可读文本",
      exact: "精确",
      approximate: "近似",
      noPage: "无页码",
      pageUnknown: "页码未记录",
      located: "已定位原文",
      needsEvidence: "仍缺证据",
      page: "第 {page} 页（{label}）",
      pageOnly: "第 {page} 页",
      pageLabel: "第 {label} 页",
      openExact: "在这一页打开 PDF。",
      openAttachment: "打开 PDF，不跳转页码。",
      abstractJump: "仅有摘要的卡片不能跳转到 PDF 页。",
      noAttachment: "这张卡片没有 PDF 附件。",
      readerUnavailable: "无法在 Zotero 阅读器中打开这个附件。",
    },
  };

  const CSS = [
    ".literature-metrics-evidence { color: CanvasText; background: transparent; font-size: 12px; line-height: 1.45; min-width: 0; max-width: 100%; box-sizing: border-box; }",
    ".literature-metrics-evidence .toolbar { display: flex; justify-content: space-between; align-items: center; gap: 8px; margin: 0 0 6px; }",
    ".literature-metrics-evidence .status, .literature-metrics-evidence .banner, .literature-metrics-evidence .support { margin: 0 0 6px; }",
    ".literature-metrics-evidence button.refresh { color: CanvasText; background: Canvas; border: 1px solid rgba(128, 128, 128, 0.55); border-radius: 3px; padding: 1px 8px; }",
    ".literature-metrics-evidence .card { border: 1px solid rgba(128, 128, 128, 0.45); background: Canvas; border-radius: 4px; padding: 6px 8px; margin: 0 0 6px; }",
    ".literature-metrics-evidence .meta { display: flex; flex-wrap: wrap; gap: 6px; }",
    ".literature-metrics-evidence .chip { border: 1px solid rgba(128, 128, 128, 0.45); border-radius: 3px; padding: 0 5px; }",
    ".literature-metrics-evidence .quote { margin: 4px 0 0; white-space: pre-wrap; overflow-wrap: anywhere; color: CanvasText; }",
    ".literature-metrics-evidence .card.openable { cursor: pointer; }",
    ".literature-metrics-evidence .card.openable:hover { outline: 1px solid Highlight; }",
    ".literature-metrics-evidence .card.disabled { cursor: default; }",
    "@media (prefers-color-scheme: dark) {",
    "  .literature-metrics-evidence .card, .literature-metrics-evidence button.refresh { border-color: rgba(255, 255, 255, 0.28); }",
    "  .literature-metrics-evidence .chip { border-color: rgba(255, 255, 255, 0.28); }",
    "}",
  ].join("\n");

  function localeOf(zotero) {
    const value = zotero && (zotero.locale || (zotero.Prefs && typeof zotero.Prefs.get === "function" && zotero.Prefs.get("intl.locale.requested")));
    return String(value || "").toLowerCase().startsWith("zh") ? "zh" : "en";
  }

  function stringsFor(locale) {
    return STRINGS[locale] || STRINGS.en;
  }

  function textStatusLabel(strings, status) {
    if (status === "full_text" || status === "pdf_text") return strings.fullText;
    if (status === "abstract" || status === "abstract_only") return strings.abstract;
    if (status === "annotations_only") return strings.annotationsOnly;
    if (status === "no_text") return strings.noText;
    return "";
  }

  function pageSourceLabel(strings, source) {
    if (source === "exact") return strings.exact;
    if (source === "approximate") return strings.approximate;
    if (source === "none") return strings.noPage;
    return strings.pageUnknown;
  }

  function supportLabel(strings, status) {
    if (status === "located") return strings.located;
    if (status === "needs_evidence") return strings.needsEvidence;
    return "";
  }

  function fill(template, values) {
    return String(template).replace(/\{(\w+)\}/g, (match, key) => values[key] == null ? match : String(values[key]));
  }

  function pageText(strings, card) {
    if (card.page != null && card.pageLabel && card.pageLabel !== String(card.page)) {
      return fill(strings.page, { page: card.page, label: card.pageLabel });
    }
    if (card.page != null) return fill(strings.pageOnly, { page: card.page });
    if (card.pageLabel) return fill(strings.pageLabel, { label: card.pageLabel });
    return "";
  }

  // The item pane is a XUL document. document.createElement() builds a XUL
  // element, which does not render inside the section's html:div. HTML nodes
  // have to be created in the XHTML namespace. A document without createElementNS
  // (unit tests) falls back to createElement.
  function element(doc, tag, className, text) {
    const node = typeof doc.createElementNS === "function"
      ? doc.createElementNS(XHTML_NS, tag)
      : doc.createElement(tag);
    if (className) {
      node.className = className;
      if (typeof node.setAttribute === "function") node.setAttribute("class", className);
    }
    if (text != null) node.textContent = text;
    return node;
  }

  function iconURI(rootURI, path) {
    const root = typeof rootURI === "string" ? rootURI : "";
    if (!root) return path;
    return (root.endsWith("/") ? root : root + "/") + path;
  }

  function replaceChildren(body, node) {
    if (typeof body.replaceChildren === "function") {
      body.replaceChildren(node);
      return;
    }
    while (body.firstChild) body.removeChild(body.firstChild);
    body.appendChild(node);
  }

  function abstractOnly(model) {
    if (!model) return false;
    if (model.textStatus === "abstract_only") return true;
    return model.cards && model.cards.length > 0 && model.cards.every((card) => card.supportTier === "abstract");
  }

  function skipped(model) {
    const codes = new Set(["unreadable-line", "oversized", "symlink", "unreadable-file", "invalid-reading"]);
    return (model.warnings || []).some((code) => codes.has(code));
  }

  function render(doc, model, locale, handlers) {
    const strings = stringsFor(locale);
    const safe = model || { status: "unavailable", cards: [] };
    const root = element(doc, "div", "literature-metrics-evidence");
    // The style lives in the HTML subtree. A XUL window has no document.head,
    // and a XUL <style> does not apply to these nodes.
    const style = element(doc, "style", "", CSS);
    root.appendChild(style);
    const toolbar = element(doc, "div", "toolbar");
    const refresh = element(doc, "button", "refresh", strings.refresh);
    if (typeof refresh.setAttribute === "function") refresh.setAttribute("type", "button");
    refresh.addEventListener("click", () => {
      if (handlers && typeof handlers.onRefresh === "function") return handlers.onRefresh();
    });
    toolbar.appendChild(refresh);
    root.appendChild(toolbar);

    if (safe.status === "loading") {
      root.appendChild(element(doc, "p", "status", strings.loading));
    }
    else if (safe.status === "unavailable") {
      const message = safe.unavailableReason === "missing" ? strings.missing : strings.unavailable;
      root.appendChild(element(doc, "p", "status", message));
    }
    else if (!safe.cards || !safe.cards.length) {
      const message = abstractOnly(safe) ? strings.abstractEmpty : strings.noEvidence;
      root.appendChild(element(doc, "p", "status", message));
    }
    else if (abstractOnly(safe)) {
      root.appendChild(element(doc, "p", "banner", strings.abstractBanner));
    }
    if (safe.source === "notes") root.appendChild(element(doc, "p", "banner from-note", strings.fromNote));
    const support = supportLabel(strings, safe.supportStatus);
    if (support) root.appendChild(element(doc, "p", "support", support));
    const tier = textStatusLabel(strings, safe.textStatus);
    if (tier && safe.readingFound && safe.cards && safe.cards.length && safe.textStatus !== "abstract_only") {
      root.appendChild(element(doc, "p", "text-status", tier));
    }
    if (skipped(safe)) root.appendChild(element(doc, "p", "warning", strings.skipped));

    const plan = handlers && typeof handlers.plan === "function" ? handlers.plan : null;
    for (const card of safe.cards || []) {
      const decision = plan ? plan(card) : null;
      const openable = !!(decision && decision.action === "open" && handlers && typeof handlers.onOpen === "function");
      const block = element(doc, "article", "card" + (decision ? (openable ? " openable" : " disabled") : ""));
      if (typeof block.setAttribute === "function") {
        block.setAttribute("data-card-id", card.cardId || "");
        block.setAttribute("data-origin", card.origin || "");
        if (card.supportTier) block.setAttribute("data-support-tier", card.supportTier);
        if (decision && !openable) block.setAttribute("aria-disabled", "true");
        if (openable) {
          block.setAttribute("role", "button");
          block.setAttribute("tabindex", "0");
        }
      }
      if (decision) {
        const reason = decision.reason;
        block.title = openable
          ? (decision.pageIndex === null ? strings.openAttachment : strings.openExact)
          : (reason === "abstract-only" ? strings.abstractJump
            : reason === "unavailable" ? strings.readerUnavailable
            : strings.noAttachment);
      }
      if (openable) {
        const activate = () => handlers.onOpen(card, decision);
        block.addEventListener("click", activate);
        block.addEventListener("keydown", (event) => {
          if (!event || (event.key !== "Enter" && event.key !== " ")) return;
          if (typeof event.preventDefault === "function") event.preventDefault();
          return activate();
        });
      }
      const meta = element(doc, "div", "meta");
      if (card.slug) meta.appendChild(element(doc, "span", "chip project", card.slug));
      const cardTier = textStatusLabel(strings, card.supportTier);
      if (cardTier) meta.appendChild(element(doc, "span", "chip tier", cardTier));
      const verify = [pageSourceLabel(strings, card.pageSource), support].filter(Boolean).join(" · ");
      if (verify) meta.appendChild(element(doc, "span", "chip verify", verify));
      block.appendChild(meta);
      const page = pageText(strings, card);
      if (page) block.appendChild(element(doc, "p", "page", page));
      block.appendChild(element(doc, "blockquote", "quote", card.quote || ""));
      root.appendChild(block);
    }
    return root;
  }

  function register(deps) {
    const Zotero = deps && deps.Zotero;
    const log = deps && typeof deps.log === "function" ? deps.log : function () {};
    const manager = Zotero && Zotero.ItemPaneManager;
    if (!manager || typeof manager.registerSection !== "function") {
      log("Item pane sections are not available in this Zotero; the evidence trail stays hidden.");
      return { available: false, reason: "missing-api", unregister() {} };
    }
    const states = new WeakMap();
    function stateFor(body) {
      let state = states.get(body);
      if (!state) {
        state = { item: null, doc: null, token: null, timer: null, painting: false };
        states.set(body, state);
      }
      return state;
    }
    async function paint(body, doc, item) {
      const state = stateFor(body);
      if (state.painting) return;
      state.painting = true;
      if (item) state.item = item;
      if (doc) state.doc = doc;
      const fallback = { status: "unavailable", unavailableReason: "unreadable", source: "none", cards: [], warnings: [] };
      try {
        let model = fallback;
        try {
          model = state.item && deps.trail ? await deps.trail.loadItem(state.item) : { status: "empty", cards: [], warnings: [] };
        }
        catch (error) {
          log(error && error.message ? error.message : error);
        }
        const root = render(state.doc, model, localeOf(Zotero), {
          onRefresh: () => paint(body, state.doc, state.item),
          plan: typeof deps.plan === "function" ? deps.plan : null,
          onOpen: typeof deps.openCard === "function"
            ? (card) => deps.openCard(card, state.item)
            : null,
        });
        replaceChildren(body, root);
        try { state.token = state.item && deps.trail ? await deps.trail.fingerprint(state.item) : ""; }
        catch { state.token = "unreadable"; }
      }
      catch (error) {
        log(error && error.message ? error.message : error);
        try {
          replaceChildren(body, render(state.doc, fallback, localeOf(Zotero), {
            onRefresh: () => paint(body, state.doc, state.item),
          }));
        }
        catch { /* the section must stay registered even if painting fails */ }
      }
      finally {
        state.painting = false;
      }
    }
    let registeredID = false;
    try {
      registeredID = manager.registerSection({
        paneID: PANE_ID,
        pluginID: PLUGIN_ID,
        header: { l10nID: HEADER_L10N_ID, icon: iconURI(deps.rootURI, HEADER_ICON) },
        sidenav: { l10nID: SIDENAV_L10N_ID, icon: iconURI(deps.rootURI, SIDENAV_ICON) },
        onInit(props) {
          const state = stateFor(props.body);
          state.doc = props.doc;
          const regular = props.item && typeof props.item.isRegularItem === "function" && props.item.isRegularItem();
          state.item = regular ? props.item : null;
          if (state.timer != null || !deps.schedule) return;
          state.timer = deps.schedule(async () => {
            if (!state.item || state.painting) return;
            let token = state.token;
            try { token = await deps.trail.fingerprint(state.item); }
            catch { return; }
            if (token !== state.token) await paint(props.body, state.doc, state.item);
          }, POLL_MS);
        },
        onDestroy(props) {
          const state = states.get(props.body);
          if (state && state.timer != null && deps.cancel) deps.cancel(state.timer);
          states.delete(props.body);
        },
        onItemChange(props) {
          const enabled = !!(props.item && typeof props.item.isRegularItem === "function" && props.item.isRegularItem());
          if (typeof props.setEnabled === "function") props.setEnabled(enabled);
          const state = stateFor(props.body);
          state.item = enabled ? props.item : null;
          state.doc = props.doc || state.doc;
          return enabled;
        },
        onRender(props) {
          const state = stateFor(props.body);
          state.doc = props.doc;
          try {
            replaceChildren(props.body, render(props.doc, { status: "loading", cards: [] }, localeOf(Zotero), {
              onRefresh: () => paint(props.body, props.doc, state.item),
            }));
          }
          catch (error) {
            log(error && error.message ? error.message : error);
          }
        },
        onAsyncRender(props) {
          const regular = props.item && typeof props.item.isRegularItem === "function" && props.item.isRegularItem();
          return paint(props.body, props.doc, regular ? props.item : null);
        },
      });
    }
    catch (error) {
      log("Could not register the evidence section: " + (error && error.message ? error.message : error));
      return { available: false, reason: "register-threw", unregister() {} };
    }
    if (!registeredID) {
      log("This Zotero rejected the evidence section.");
      return { available: false, reason: "register-rejected", unregister() {} };
    }
    return {
      available: true,
      registeredID,
      unregister() {
        try {
          if (typeof manager.unregisterSection === "function") manager.unregisterSection(registeredID);
        }
        catch (error) {
          log("Could not unregister the evidence section: " + (error && error.message ? error.message : error));
        }
      },
    };
  }

  return Object.freeze({
    register,
    render,
    stringsFor,
    localeOf,
    CSS,
    PANE_ID,
    PLUGIN_ID,
    HEADER_L10N_ID,
    SIDENAV_L10N_ID,
    HEADER_ICON,
    SIDENAV_ICON,
    POLL_MS,
  });
})();
