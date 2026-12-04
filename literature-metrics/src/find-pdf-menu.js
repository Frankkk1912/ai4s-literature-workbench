/* Zotero item-menu entry for the desktop Find Available PDF executor. */
var LiteratureFindPdfMenu = (function () {
  "use strict";

  const MENU_ID = "literature-metrics-find-pdf-menuitem";
  const LABEL = "Find Available PDF (Workbench)";
  const XUL = "http://www.mozilla.org/keymaster/gatekeeper/there.is.only.xul";

  function create({ executor, maxItems, confirm, notify, log }) {
    const windows = new Map();
    let stopped = false;
    let busy = false;

    function selectedItems(win) {
      return (win.ZoteroPane?.getSelectedItems() || [])
        .filter((item) => item.isRegularItem() && Number.isInteger(item.libraryID) && /^[A-Z0-9]{8}$/.test(item.key))
        .map(({ libraryID, key }) => ({ libraryID, key }));
    }

    function setBusy(value) {
      busy = value;
      for (const { entry } of windows.values()) entry.disabled = value;
    }

    async function find(win) {
      if (busy || !windows.has(win)) return;
      setBusy(true);
      const isActive = () => !stopped && windows.has(win);
      try {
        const targets = selectedItems(win);
        if (!targets.length) return;
        if (targets.length > maxItems) {
          notify(win, "Select at most " + maxItems + " regular items to look up PDFs.");
          return;
        }
        if (!await confirm(win, executor.confirmText(targets)) || !isActive()) return;
        const results = await executor.executeSelection(targets, { shouldContinue: isActive });
        if (!isActive()) return;
        const counts = { found: 0, not_found: 0, skipped: 0, failed: 0 };
        for (const result of results) counts[result.status] += 1;
        notify(win, "Attached " + counts.found + " PDF(s). "
          + "Unavailable: " + counts.not_found + ". Skipped: " + counts.skipped + ". Failed: " + counts.failed + ". "
          + "For missing PDFs, try the workbench’s legal open-access routes.");
      } catch (error) {
        log(error);
        if (isActive()) notify(win, "Zotero could not complete Find Available PDF.");
      } finally {
        setBusy(false);
      }
    }

    function attach(win) {
      if (stopped || !win || windows.has(win)) return;
      const menu = win.document?.getElementById("zotero-itemmenu");
      if (!menu) return;
      const entry = win.document.createXULElement
        ? win.document.createXULElement("menuitem")
        : win.document.createElementNS(XUL, "menuitem");
      entry.id = MENU_ID;
      entry.setAttribute("label", LABEL);
      const command = () => find(win);
      const popup = (event) => {
        if (event.target !== menu) return;
        entry.hidden = selectedItems(win).length === 0;
        entry.disabled = busy;
      };
      const unload = () => detach(win);
      entry.addEventListener("command", command);
      menu.addEventListener("popupshowing", popup);
      win.addEventListener("unload", unload);
      menu.appendChild(entry);
      windows.set(win, { menu, entry, command, popup, unload });
    }

    function detach(win) {
      const registration = windows.get(win);
      if (!registration) return;
      const { menu, entry, command, popup, unload } = registration;
      entry.removeEventListener("command", command);
      menu.removeEventListener("popupshowing", popup);
      win.removeEventListener("unload", unload);
      entry.remove();
      windows.delete(win);
    }

    function stop() {
      stopped = true;
      for (const win of windows.keys()) detach(win);
    }

    return Object.freeze({ attach, detach, stop });
  }

  return Object.freeze({ create, LABEL });
})();
