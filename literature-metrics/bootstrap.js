/*
 * Literature Metrics, Article Type, Agent Tags, AI Summary, and Priority bootstrap entrypoint.
 *
 * Metrics and article-type data remain read-only. The item menu also exposes
 * Zotero’s Find Available PDF after explicit confirmation.
 */

// Zotero 10 (Firefox 140) already has Services in the bootstrap scope and no
// longer ships resource://gre/modules/Services.sys.mjs. Importing it throws
// and would abort startup. Zotero 7 still needs the module when the global
// is absent. Do not declare `var Services`: that would shadow the Zotero 10 global.
if (typeof Services === "undefined") {
  try {
    Services = ChromeUtils.importESModule("resource://gre/modules/Services.sys.mjs").Services;
  }
  catch (_error) { /* a later startup report covers a genuinely missing Services */ }
}
var LiteratureMetricsRuntime = null;
var WorkbenchPluginChannel = null;
var MetricsBackfillMenu = null;
var FindPdfMenu = null;
var EvidencePane = null;
var evidenceChromeHandle = null;

// Startup failures must never escape unlogged again: report them to both the
// Error Console (logError) and the debug output (debug), with the full error
// message and stack so a real-Zotero smoke can always show the cause.
function reportStartupProblem(prefix, error) {
  const message = error && error.message ? error.message : String(error);
  const stack = error && error.stack ? `\n${error.stack}` : "";
  const detail = `${prefix} ${message}${stack}`;
  try { Zotero.logError(detail); } catch { /* never let logging rethrow */ }
  try { Zotero.debug(detail); } catch { /* never let logging rethrow */ }
}

// The Zotero main window's own interval timer works in bootstrap scopes where
// Timer.sys.mjs cannot be imported.
function windowChannelTimer(window) {
  return {
    schedule: (task, ms) => window.setInterval(task, ms),
    cancel: (id) => window.clearInterval(id),
  };
}

// Last-resort fallback: a re-arming setTimeout loop that satisfies the same
// repeating schedule/cancel contract the channel expects.
function setTimeoutChannelTimer() {
  const live = new Map();
  return {
    schedule(task, ms) {
      const handle = {};
      let stopped = false;
      // unref so a leftover fallback timer cannot hold a Node test process open.
      // Zotero's own event loop keeps the timer alive in the desktop app.
      const arm = (fn) => {
        const pending = setTimeout(fn, ms);
        if (pending && typeof pending.unref === "function") pending.unref();
        return pending;
      };
      let pending = arm(function fire() {
        if (stopped) return;
        try { task(); }
        finally {
          if (!stopped) pending = arm(fire);
        }
      });
      handle.stop = () => { stopped = true; clearTimeout(pending); };
      live.set(handle, handle.stop);
      return handle;
    },
    cancel(handle) {
      const stop = live.get(handle);
      if (stop) {
        stop();
        live.delete(handle);
      }
    },
  };
}

function resolveChannelTimer() {
  try {
    const { setInterval, clearInterval } = ChromeUtils.importESModule("resource://gre/modules/Timer.sys.mjs");
    return { schedule: setInterval, cancel: clearInterval };
  }
  catch { /* fall through to the window timer */ }
  try {
    const window = Zotero.getMainWindow && Zotero.getMainWindow();
    if (window && typeof window.setInterval === "function" && typeof window.clearInterval === "function") {
      return windowChannelTimer(window);
    }
  }
  catch { /* fall through to the setTimeout loop */ }
  if (typeof setTimeout === "function" && typeof clearTimeout === "function") {
    return setTimeoutChannelTimer();
  }
  throw new Error("No safe repeating timer is available in this Zotero bootstrap scope.");
}

// Everything the jobs channel needs is resolved here, after the metrics
// columns are already running, so a channel failure can only disable the
// channel itself. This must never call Components.utils.importGlobalProperties:
// that API can throw in Zotero plugin sandboxes and once killed the whole
// startup, taking the metrics columns down with it.
async function startJobsChannel(data, scope) {
  // Resolves the workbench data directory for the jobs channel. A failure here
  // must not block the channel: plugin-channel.js keeps an inline fallback.
  try {
    Services.scriptloader.loadSubScript(data.rootURI + "src/data-dir.js", scope);
  }
  catch (error) {
    reportStartupProblem("Workbench data dir:", error);
  }
  // native-merge.js should load first so plugin-channel.js can bind the same-scope
  // LiteratureNativeMerge var. It is isolated in its own try/catch: a load failure
  // must not take down the jobs channel, ping, or metrics columns. createDesktop
  // then passes merge: null and native-merge jobs are rejected at runtime.
  try {
    Services.scriptloader.loadSubScript(data.rootURI + "src/native-merge.js", scope);
  }
  catch (error) {
    reportStartupProblem("Workbench native-merge:", error);
  }
  Services.scriptloader.loadSubScript(data.rootURI + "src/plugin-channel.js", scope);
  // In Zotero 7+ bootstrap scopes IOUtils and PathUtils are already globals;
  // fall back to a guarded ES module import only when they are missing.
  let channelIOUtils = typeof IOUtils === "undefined" ? undefined : IOUtils;
  let channelPathUtils = typeof PathUtils === "undefined" ? undefined : PathUtils;
  if (!channelIOUtils) {
    channelIOUtils = ChromeUtils.importESModule("resource://gre/modules/IOUtils.sys.mjs").IOUtils;
  }
  if (!channelPathUtils) {
    channelPathUtils = ChromeUtils.importESModule("resource://gre/modules/PathUtils.sys.mjs").PathUtils;
  }
  const timer = resolveChannelTimer();
  WorkbenchPluginChannel = scope.LiteraturePluginChannel.createDesktop({
    Zotero,
    Services,
    Components,
    IOUtils: channelIOUtils,
    PathUtils: channelPathUtils,
    schedule: timer.schedule,
    cancel: timer.cancel,
    version: data.version,
  });
  await WorkbenchPluginChannel.start();
  return WorkbenchPluginChannel;
}

function registerEvidenceLocales(rootURI) {
  try {
    if (!Components.classes || !Components.classes["@mozilla.org/addons/addon-manager-startup;1"]) return;
    const registrar = Components.classes["@mozilla.org/addons/addon-manager-startup;1"]
      .getService(Components.interfaces.amIAddonManagerStartup);
    const manifestURI = Services.io.newURI(rootURI + "manifest.json");
    evidenceChromeHandle = registrar.registerChrome(manifestURI, [
      ["locale", "zotero", "en-US", rootURI + "locale/en-US/"],
      ["locale", "zotero", "zh-CN", rootURI + "locale/zh-CN/"],
    ]);
  }
  catch (error) {
    reportStartupProblem("Workbench evidence locale:", error);
  }
}

function insertEvidenceFTL(window) {
  try {
    const host = window && window.MozXULElement;
    if (host && typeof host.insertFTLIfNeeded === "function") host.insertFTLIfNeeded("literature-metrics.ftl");
  }
  catch (error) {
    reportStartupProblem("Workbench evidence locale:", error);
  }
}

function channelIO() {
  let channelIOUtils = typeof IOUtils === "undefined" ? undefined : IOUtils;
  let channelPathUtils = typeof PathUtils === "undefined" ? undefined : PathUtils;
  if (!channelIOUtils) channelIOUtils = ChromeUtils.importESModule("resource://gre/modules/IOUtils.sys.mjs").IOUtils;
  if (!channelPathUtils) channelPathUtils = ChromeUtils.importESModule("resource://gre/modules/PathUtils.sys.mjs").PathUtils;
  return { IOUtils: channelIOUtils, PathUtils: channelPathUtils };
}

function startEvidencePane(data, scope) {
  // The section is optional. A missing ItemPaneManager, a rejected registration,
  // or a script error must not take down columns or the jobs channel.
  try {
    try { Services.scriptloader.loadSubScript(data.rootURI + "src/data-dir.js", scope); }
    catch (error) { reportStartupProblem("Workbench data dir:", error); }
    Services.scriptloader.loadSubScript(data.rootURI + "src/evidence-trail.js", scope);
    Services.scriptloader.loadSubScript(data.rootURI + "src/evidence-reader.js", scope);
    Services.scriptloader.loadSubScript(data.rootURI + "src/evidence-pane.js", scope);
    if (!scope.LiteratureEvidenceTrail || !scope.LiteratureEvidencePane) return;
    const io = channelIO();
    const timer = resolveChannelTimer();
    const reader = scope.LiteratureEvidenceReader && typeof scope.LiteratureEvidenceReader.createDesktop === "function"
      ? scope.LiteratureEvidenceReader.createDesktop({ Zotero })
      : null;
    insertEvidenceFTL(Zotero.getMainWindow?.());
    EvidencePane = scope.LiteratureEvidencePane.register({
      Zotero,
      rootURI: data.rootURI,
      trail: scope.LiteratureEvidenceTrail.createDesktop({
        Zotero, Services, Components, IOUtils: io.IOUtils, PathUtils: io.PathUtils,
      }),
      plan: reader ? (card) => reader.plan(card) : null,
      openCard: reader ? (card, item) => reader.open(card, item) : null,
      schedule: timer.schedule,
      cancel: timer.cancel,
      log: (message) => reportStartupProblem("Workbench evidence:", { message: String(message) }),
    });
  }
  catch (error) {
    reportStartupProblem("Workbench evidence:", error);
  }
}

function startFindPdfMenu(data, scope) {
  // Both the desktop channel and the menu share the executor. Each optional
  // surface can fail independently of the metrics columns.
  try {
    Services.scriptloader.loadSubScript(data.rootURI + "src/find-pdf.js", scope);
  }
  catch (error) {
    reportStartupProblem("Workbench find-pdf:", error);
    return;
  }
  if (!scope.LiteratureFindPdf) return;
  try {
    Services.scriptloader.loadSubScript(data.rootURI + "src/find-pdf-menu.js", scope);
    const menu = scope.LiteratureFindPdfMenu;
    if (!menu) return;
    FindPdfMenu = menu.create({
      executor: scope.LiteratureFindPdf.createDesktop({ Zotero }),
      maxItems: scope.LiteratureFindPdf.MAX_KEYS,
      confirm: (win, text) => Services.prompt.confirm(win, menu.LABEL, text),
      notify: (win, text) => Services.prompt.alert(win, menu.LABEL, text),
      log: (error) => reportStartupProblem("Workbench find-pdf menu:", error),
    });
    FindPdfMenu.attach(Zotero.getMainWindow?.());
  }
  catch (error) {
    reportStartupProblem("Workbench find-pdf menu:", error);
  }
}

async function startup(data) {
  try {
    await Zotero.initializationPromise;
    const scope = {
      Zotero,
      rootURI: data.rootURI,
    };
    Services.scriptloader.loadSubScript(data.rootURI + "src/metrics-payload.js", scope);
    Services.scriptloader.loadSubScript(data.rootURI + "src/article-types.js", scope);
    Services.scriptloader.loadSubScript(data.rootURI + "src/semantic-tags.js", scope);
    Services.scriptloader.loadSubScript(data.rootURI + "src/ai-summaries.js", scope);
    Services.scriptloader.loadSubScript(data.rootURI + "src/priorities.js", scope);
    Services.scriptloader.loadSubScript(data.rootURI + "src/literature-metrics.js", scope);
    LiteratureMetricsRuntime = scope.LiteratureMetrics;
    // Metrics start FIRST and independently: the columns must appear even if
    // every step of the jobs channel below fails.
    await LiteratureMetricsRuntime.start({ id: data.id, version: data.version, rootURI: data.rootURI });
    registerEvidenceLocales(data.rootURI);
    startEvidencePane(data, scope);
    startFindPdfMenu(data, scope);
    // The channel is returned only when its start() fully succeeded, so the menu
    // never registers against a half-started channel whose submit would fail.
    let jobsChannel = null;
    try {
      jobsChannel = await startJobsChannel(data, scope);
    }
    catch (error) {
      // Log loudly but keep the metrics columns alive; shutdown still attempts
      // a channel stop if start() got far enough to need cleanup.
      reportStartupProblem("Workbench jobs channel:", error);
    }
    // The backfill menu starts LAST and in its own try/catch, so a menu failure
    // (including a load/parse error of metrics-backfill-menu.js) can take down
    // neither the metrics columns nor the jobs channel. Without a live channel
    // it stays unregistered instead of adding dead menu entries.
    try {
      if (jobsChannel) {
        Services.scriptloader.loadSubScript(data.rootURI + "src/metrics-backfill-menu.js", scope);
        if (scope.LiteratureMetricsBackfillMenu) {
          const menuTimer = resolveChannelTimer();
          scope.LiteratureMetricsBackfillMenu.start({
            channel: jobsChannel,
            schedule: menuTimer.schedule,
            cancel: menuTimer.cancel,
            confirm: (title, text) => Services.prompt.confirm(Zotero.getMainWindow(), title, text),
          });
          MetricsBackfillMenu = scope.LiteratureMetricsBackfillMenu;
        }
      }
    }
    catch (error) {
      reportStartupProblem("Workbench metrics backfill menu:", error);
    }
  }
  catch (error) {
    // A channel failure is already isolated above; anything reaching here is a
    // metrics-startup problem and must still be visible in Zotero's logs.
    reportStartupProblem("Workbench literature-metrics startup:", error);
  }
}

async function shutdown() {
  if (EvidencePane) {
    try { EvidencePane.unregister(); }
    catch (error) { reportStartupProblem("Workbench evidence:", error); }
    EvidencePane = null;
  }
  if (evidenceChromeHandle) {
    try { evidenceChromeHandle.destruct(); }
    catch (error) { reportStartupProblem("Workbench evidence locale:", error); }
    evidenceChromeHandle = null;
  }
  FindPdfMenu?.stop();
  FindPdfMenu = null;
  if (MetricsBackfillMenu) {
    try { await MetricsBackfillMenu.stop(); }
    catch (error) { reportStartupProblem("Workbench metrics backfill menu:", error); }
    MetricsBackfillMenu = null;
  }
  if (WorkbenchPluginChannel) {
    try { await WorkbenchPluginChannel.stop(); }
    catch (error) { reportStartupProblem("Workbench jobs channel:", error); }
    WorkbenchPluginChannel = null;
  }
  if (LiteratureMetricsRuntime) {
    await LiteratureMetricsRuntime.stop();
    LiteratureMetricsRuntime = null;
  }
}

// The item tree may finish loading after APP_STARTUP. Re-running start() is
// idempotent and re-registers any columns that failed or were wiped.
async function onMainWindowLoad(data) {
  insertEvidenceFTL(data.window ?? Zotero.getMainWindow?.());
  try { FindPdfMenu?.attach(data.window ?? Zotero.getMainWindow?.()); }
  catch (error) { reportStartupProblem("Workbench find-pdf menu:", error); }
  if (!LiteratureMetricsRuntime) return;
  try {
    await LiteratureMetricsRuntime.start({ id: data.id, version: data.version, rootURI: data.rootURI });
  }
  catch (error) {
    reportStartupProblem("Workbench literature-metrics startup:", error);
  }
}

function onMainWindowUnload(data) {
  FindPdfMenu?.detach(data.window ?? Zotero.getMainWindow?.());
}

function install() {}

function uninstall() {}
