/*
 * Workbench data directory. Same precedence as runtime defaultDataDir and as
 * the jobs channel: LITERATURE_ZOTERO_MCP_DATA_DIR, then legacy ZOTEUS_DATA_DIR,
 * then the OS default. Never the Zotero profile.
 *
 * "var" so Services.scriptloader.loadSubScript attaches the export to the
 * caller's scope; assigning to globalThis would miss the scope and crash startup.
 */
// eslint-disable-next-line no-unused-vars -- this var IS the module export
var LiteratureDataDir = (function () {
  "use strict";

  function read(env, key) {
    const value = env(key);
    return value == null ? "" : String(value);
  }

  /**
   * @param {{ env: (key: string) => string, isWin: boolean, isMac: boolean, home: string, join: (...parts: string[]) => string }} input
   * @returns {string}
   */
  function resolve(input) {
    const env = input.env;
    const join = input.join;
    const override = read(env, "LITERATURE_ZOTERO_MCP_DATA_DIR") || read(env, "ZOTEUS_DATA_DIR");
    if (override) return override;
    if (input.isWin) {
      const appData = read(env, "APPDATA").trim();
      return join(appData || join(input.home, "AppData", "Roaming"), "literature-zotero-mcp");
    }
    if (input.isMac) return join(input.home, "Library", "Application Support", "literature-zotero-mcp");
    const xdg = read(env, "XDG_DATA_HOME");
    return join(xdg || join(input.home, ".local", "share"), "literature-zotero-mcp");
  }

  return Object.freeze({ resolve });
})();
