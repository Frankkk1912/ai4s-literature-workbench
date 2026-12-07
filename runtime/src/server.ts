import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { AuthInfo } from '@modelcontextprotocol/sdk/server/auth/types.js';
import type { ZoteusConfig } from './config.js';
import { createLogger, type Logger } from './lib/logger.js';
import { RateLimitedFetcher } from './api/http.js';
import { WebApiClient } from './api/web-client.js';
import { LocalApiClient } from './api/local-client.js';
import { LocalWebClient } from './api/local-writer.js';
import { probeCapabilities } from './router/capabilities.js';
import { SERVER_NAME, SERVER_VERSION } from './lib/server-identity.js';
import { LibraryRouter } from './router/library-router.js';
import { SchemaService } from './schema/schema-service.js';
import { join } from 'node:path';
import { StyleResolver } from './features/citation/styles.js';
import { TranslationServerClient } from './features/citation/translation-server.js';
import { SearchIndex } from './features/search/index-manager.js';
import { createEmbeddingProvider } from './features/search/embeddings.js';
import { loadIndex, saveIndex } from './features/search/persistence.js';
import { ScholarGraph } from './features/scholar/graph.js';
import { resolveOpenAlexApiKey } from './features/scholar/openalex.js';
import { registerAllTools, type ToolContext, type ToolDefinition } from './registry/registry.js';
import { registerResources } from './resources/index.js';
import { registerPrompts } from './prompts/index.js';
import { tools } from './tools/index.js';
import { filterToolDescription, type HiddenToolInfo, type HiddenToolReason } from './lib/tool-profiles.js';

export interface ContextOverrides {
  /** Per-user Zotero API key (multi-tenant); defaults to config.apiKey. */
  apiKey?: string;
  /** Per-user Zotero userID; scopes the search index file and is the cache key. */
  zoteroUserId?: number;
}

/**
 * Workbench tools. Read-only mode also allows local-only tools and zotero_index.
 */
export const WORKBENCH_TOOL_NAMES = new Set([
  'setup_status',
  'open_setup',
  'install_search_helper',
  'zotero_whoami',
  'zotero_search_items',
  'zotero_lookup_identifiers',
  'zotero_get_item',
  'zotero_get_fulltext',
  'zotero_fulltext_context',
  'zotero_find_available_pdf',
  'zotero_list_collections',
  'zotero_apply_fulltext_handoff',
  'zotero_apply_import_plan',
  'zotero_apply_metrics_plan',
  'zotero_backfill_metrics',
  'zotero_apply_citation_plan',
  'zotero_find_duplicates',
  'zotero_apply_dedupe_plan',
  'zotero_semantic_tag_context',
  'zotero_apply_semantic_tags',
  'zotero_cleanup_auto_tags',
  'zotero_semantic_tag_vocabulary',
  'zotero_tag_manager',
  'zotero_sync_literature_project',
  'zotero_ai_summary_context',
  'zotero_apply_ai_summaries',
  'review_project_init',
  'review_corpus_build',
  'review_passages',
  'review_evidence_add',
  'review_evidence_list',
  'review_evidence_update',
  'review_evidence_remove',
  'review_outline_check',
  'review_verify_draft',
  'review_export',
  'zotero_apply_review_notes',
  'zotero_apply_artifact_note',
  'close_reading_annotations',
  'close_reading_prepare',
  'close_reading_text',
  'close_reading_submit',
  'close_reading_get',
  'close_reading_import_notes',
  'close_reading_promote',
  'zotero_apply_close_reading_notes',
]);

/**
 * Tools that act on this computer and never mutate the library. Read-only mode
 * keeps them. Remote (OAuth) deployments hide local setup and review files.
 */
const LOCAL_ONLY_TOOLS = new Set([
  'open_setup',
  'install_search_helper',
  'review_project_init',
  'review_corpus_build',
  'review_passages',
  'review_evidence_add',
  'review_evidence_list',
  'review_evidence_update',
  'review_evidence_remove',
  'review_outline_check',
  'review_verify_draft',
  'review_export',
  'close_reading_annotations',
  'close_reading_prepare',
  'close_reading_text',
  'close_reading_submit',
  'close_reading_get',
  'close_reading_import_notes',
  'close_reading_promote',
]);

function isLocalOnlyTool(name: string): boolean {
  return LOCAL_ONLY_TOOLS.has(name) || name === 'zotero_apply_review_notes' || name === 'zotero_apply_close_reading_notes';
}

export function selectActiveTools(config: ZoteusConfig): ToolDefinition[] {
  const profiled = (config.toolProfile === 'workbench'
    ? tools.filter((tool) => WORKBENCH_TOOL_NAMES.has(tool.name))
    : tools
  // A remote (OAuth) deployment deliberately has no local setup page or helper download: its
  // callers are on another machine, so those tools are not offered there.
  ).filter((tool) => !(config.oauth.enabled && isLocalOnlyTool(tool.name)));
  return config.readOnly
    ? profiled.filter((t) => t.annotations?.readOnlyHint === true || t.name === 'zotero_index' || LOCAL_ONLY_TOOLS.has(t.name))
    : profiled;
}

/** Which registered tools the active setup hides, and why, in selection order:
 * the workbench profile first, then the remote (OAuth) filter, then read-only. */
export function listHiddenTools(config: ZoteusConfig): HiddenToolInfo[] {
  const active = new Set(selectActiveTools(config).map((t) => t.name));
  const hidden: HiddenToolInfo[] = [];
  for (const tool of tools) {
    if (active.has(tool.name)) continue;
    let reason: HiddenToolReason = 'read_only';
    if (config.toolProfile === 'workbench' && !WORKBENCH_TOOL_NAMES.has(tool.name)) {
      reason = 'workbench_profile';
    } else if (config.oauth.enabled && isLocalOnlyTool(tool.name)) {
      reason = 'remote_deployment';
    }
    hidden.push({ name: tool.name, reason });
  }
  return hidden;
}

/**
 * Build the (expensive) per-context state: Zotero clients, capability probe, router,
 * schema, search index, etc. With no overrides this is the operator/shared context
 * (identical to M10). With a per-user apiKey it is that tenant's context.
 */
export async function buildContext(config: ZoteusConfig, overrides: ContextOverrides = {}): Promise<ToolContext> {
  const logger = createLogger(config.logLevel, config.logFormat);
  const apiKey = overrides.apiKey ?? config.apiKey;
  const perUser = overrides.apiKey !== undefined;
  const fetcher = new RateLimitedFetcher({ maxConcurrency: 4, logger });
  // With no Zotero key, saving goes through Zotero 10 or later on this computer when it is there:
  // Zotero asks the user once in its own window. A key, when present, is always what saves.
  const web =
    !apiKey && !perUser && config.local !== 'off' && config.localWrites !== 'off'
      ? new LocalWebClient({ port: config.localPort, contactEmail: config.contactEmail, logger })
      : new WebApiClient({ apiKey, fetcher, contactEmail: config.contactEmail, logger });
  // Per-user (hosted) contexts never touch the operator's desktop local API.
  const local = !perUser && config.local !== 'off' ? new LocalApiClient({ port: config.localPort, fetcher }) : undefined;

  const capabilities = await probeCapabilities(config, { web, local, logger });
  const router = new LibraryRouter({ config, capabilities, web, local });
  const schema = new SchemaService({ web });
  const styles = new StyleResolver({ cacheDir: join(config.dataDir, 'csl-styles') });
  const translation = new TranslationServerClient(config.translationServerUrl, fetcher);
  const search = new SearchIndex({ embedder: createEmbeddingProvider(config, logger), logger });

  const searchIndexPath = join(
    config.dataDir,
    overrides.zoteroUserId !== undefined ? `search-index-${overrides.zoteroUserId}.json` : 'search-index.json',
  );
  await loadIndex(search, searchIndexPath).catch(() => false);
  const scholar = new ScholarGraph({
    fetcher,
    mailto: config.contactEmail,
    apiKey: config.openalexApiKey ?? resolveOpenAlexApiKey() ?? undefined,
  });

  const ctx: ToolContext = {
    config,
    capabilities,
    router,
    schema,
    web,
    local,
    styles,
    translation,
    search,
    scholar,
    logger,
    searchIndexPath,
  };
  ctx.hiddenTools = listHiddenTools(config);
  const hiddenNames = new Set(ctx.hiddenTools.map((tool) => tool.name));
  ctx.toolCatalog = selectActiveTools(config).map((t) => ({
    name: t.name,
    title: t.title,
    description: filterToolDescription(t.description, hiddenNames),
    deferLoading: t.deferLoading,
  }));
  return ctx;
}

/** Create a fresh McpServer bound to a (possibly per-user) ToolContext. */
export function createServer(ctx: ToolContext): McpServer {
  const server = new McpServer(
    { name: SERVER_NAME, version: SERVER_VERSION },
    {
      capabilities: {
        tools: { listChanged: true },
        resources: { listChanged: true },
        prompts: { listChanged: true },
      },
      instructions:
        'Literature Zotero MCP exposes your Zotero library for auditable evidence workflows. Call setup_status first in a new session to learn what works now and what needs the user; when a key is wanted, call open_setup so the user pastes it into a local page, never into chat. Then call zotero_whoami to resolve identity. Prefer zotero_search_items for discovery, zotero_list_collections to find a collection key, zotero_get_item for one item (concise by default; pass response_format: "detailed" when you need the full record before a write), and zotero_find_duplicates for read-only batch duplicate detection. Apply standalone import and existing-collection metrics plans only after their explicit review gates. The low-risk project-sync path may automatically apply available EasyScholar metrics for new create/reuse actions while preserving user Extra and unrelated tags. For Agent tags, call zotero_semantic_tag_context before zotero_apply_semantic_tags; the latter is an explicitly user-enabled automatic workflow that writes only AI4S:Semantic tags and optionally removes Zotero automatic tags while saving a plan and receipt. To merge, rename, or retire duplicate or unused tags, call zotero_tag_manager: scan, plan, dry-run, then apply with the confirmed plan hash so item tags and the semantic vocabulary stay together. Generate AI Summary metadata only after an explicit user request: call zotero_ai_summary_context, write one Chinese sentence by default using only each returned title and abstract, then call zotero_apply_ai_summaries; never run this during import, project sync, metrics, tags, or report updates. Call tools sequentially rather than in large parallel batches — Zotero rate-limits, and parallel or very long calls can time out.',
    },
  );
  registerAllTools(server, selectActiveTools(ctx.config), ctx);
  registerResources(server, ctx);
  registerPrompts(server);
  return server;
}

export interface BuiltServer {
  server: McpServer;
  ctx: ToolContext;
  /**
   * Create a fresh McpServer sharing the same (expensive) ToolContext. Used by the
   * HTTP transport to give each MCP session its own server/transport pair — a single
   * McpServer/transport cannot be reused across sessions (it rejects a second
   * `initialize` with "Server already initialized").
   */
  createServer: () => McpServer;
}

/** Operator/shared server (stdio + the no-auth HTTP path). Preserves the M10 signature. */
export async function buildServer(config: ZoteusConfig): Promise<BuiltServer> {
  const ctx = await buildContext(config);
  if (config.readOnly || config.toolProfile !== 'full') {
    ctx.logger.info(
      `Tool profile ${config.toolProfile}${config.readOnly ? ' (read-only)' : ''}: exposing ${selectActiveTools(config).length}/${tools.length} tools.`,
    );
  }
  return { server: createServer(ctx), ctx, createServer: () => createServer(ctx) };
}

/**
 * Resolves a ToolContext per authenticated user (keyed by zoteroUserId), caching the
 * expensive build. Sessions without a per-user Zotero key (passcode/stdio/no-auth) fall
 * back to the operator context. Eviction only drops the cache entry; live sessions keep
 * the ctx they already closed over.
 */
export class ContextCache {
  private readonly entries = new Map<number, { ctx: ToolContext; lastUsed: number }>();
  private order = 0;

  constructor(
    private readonly config: ZoteusConfig,
    private readonly operatorCtx: ToolContext,
    private readonly maxEntries = 50,
  ) {}

  async resolve(authInfo?: AuthInfo): Promise<ToolContext> {
    const extra = authInfo?.extra as { zoteroKey?: string; zoteroUserId?: number; username?: string } | undefined;
    const zoteroKey = extra?.zoteroKey;
    const zoteroUserId = extra?.zoteroUserId;
    if (!zoteroKey || zoteroUserId === undefined) return this.operatorCtx;

    const hit = this.entries.get(zoteroUserId);
    if (hit) {
      hit.lastUsed = ++this.order;
      return hit.ctx;
    }
    const ctx = await buildContext(this.config, { apiKey: zoteroKey, zoteroUserId });
    this.entries.set(zoteroUserId, { ctx, lastUsed: ++this.order });
    this.evictIfNeeded();
    return ctx;
  }

  /** Persist every live context's search index (operator + per-user). Best-effort. */
  async flushIndexes(): Promise<void> {
    const ctxs = [this.operatorCtx, ...[...this.entries.values()].map((e) => e.ctx)];
    await Promise.allSettled(ctxs.map((c) => saveIndex(c.search, c.searchIndexPath)));
  }

  private evictIfNeeded(): void {
    while (this.entries.size > this.maxEntries) {
      let oldestKey: number | undefined;
      let oldest = Infinity;
      for (const [k, v] of this.entries) {
        if (v.lastUsed < oldest) {
          oldest = v.lastUsed;
          oldestKey = k;
        }
      }
      if (oldestKey === undefined) break;
      this.entries.delete(oldestKey);
    }
  }
}

export type { Logger };
