import { describe, it, expect, vi } from 'vitest';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { registerAllTools, type ToolContext } from '../../src/registry/registry.js';
import { registerResources } from '../../src/resources/index.js';
import { registerPrompts } from '../../src/prompts/index.js';
import { tools } from '../../src/tools/index.js';
import { createServer } from '../../src/server.js';
import { SERVER_NAME, SERVER_VERSION } from '../../src/lib/server-identity.js';

function fakeCtx(): ToolContext {
  const cloud = { userID: 19552201, username: 'oscardvs', access: { user: { write: true } } };
  return {
    config: { local: 'off', libraryType: 'user' } as any,
    capabilities: { cloud: cloud as any, localApi: false },
    router: {
      whoami: () => cloud,
      defaultLibrary: () => ({ type: 'user', id: 19552201 }),
      searchItems: vi.fn(async () => ({
        data: [
          {
            key: 'ABCD1234',
            version: 2114,
            data: {
              itemType: 'journalArticle',
              title: 'Deep Learning',
              date: '2021',
              creators: [{ creatorType: 'author', lastName: 'Hinton' }],
            },
          },
        ],
        totalResults: 1,
        lastModifiedVersion: 2114,
      })),
      getItem: vi.fn(async () => ({
        key: 'ABCD1234',
        data: { itemType: 'journalArticle', title: 'Deep Learning' },
      })),
      getItemWithMetadata: vi.fn(async () => ({
        data: { key: 'ABCD1234', data: { itemType: 'journalArticle', title: 'Deep Learning' } },
        source: 'cloud',
        lastModifiedVersion: 2114,
      })),
      getItemChildren: vi.fn(async () => ({ data: [], totalResults: 0, lastModifiedVersion: 0 })),
      listCollections: vi.fn(async () => ({
        data: [{ key: 'COLL', data: { name: 'Reading' } }],
        totalResults: 1,
        lastModifiedVersion: 1,
      })),
    } as any,
    schema: {
      getSchema: vi.fn(async () => ({
        version: 39,
        itemTypes: [{ itemType: 'book', fields: [{ field: 'title' }] }],
      })),
      itemTypeNames: vi.fn(async () => ['book']),
    } as any,
    web: {} as any,
    styles: {
      resolveId: (n: string) => n,
      fetchStyle: async () => '',
      fetchLocale: async () => '',
    } as any,
    translation: { isUp: async () => false } as any,
    search: {
      isEmpty: true,
      embedderName: 'none',
      status: () => ({}),
      query: async () => [],
    } as any,
    scholar: {
      lookup: async () => null,
      references: async () => [],
      citations: async () => [],
      related: async () => [],
    } as any,
    toolCatalog: tools.map((t) => ({ name: t.name, title: t.title, description: t.description })),
    logger: { debug() {}, info() {}, warn() {}, error() {} },
  };
}

async function connect() {
  const server = new McpServer(
    { name: 'ai4s-literature-zotero-test', version: '0.0.0' },
    { capabilities: { tools: {}, resources: {}, prompts: {} } },
  );
  const ctx = fakeCtx();
  registerAllTools(server, tools, ctx);
  registerResources(server, ctx);
  registerPrompts(server);
  const [clientT, serverT] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'test', version: '0.0.0' });
  await Promise.all([server.connect(serverT), client.connect(clientT)]);
  return { client, ctx };
}

describe('Literature Zotero MCP server (in-process)', () => {
  it('lists all sixty-eight tools', async () => {
    const { client } = await connect();
    const { tools: listed } = await client.listTools();
    const names = listed.map((t) => t.name).sort();
    expect(names).toEqual([
      'close_reading_annotations',
      'close_reading_get',
      'close_reading_import_notes',
      'close_reading_prepare',
      'close_reading_promote',
      'close_reading_submit',
      'close_reading_text',
      'install_search_helper',
      'onboarding_pairing_code',
      'open_setup',
      'review_corpus_build',
      'review_evidence_add',
      'review_evidence_list',
      'review_evidence_remove',
      'review_evidence_update',
      'review_export',
      'review_outline_check',
      'review_passages',
      'review_project_init',
      'review_verify_draft',
      'search_tools',
      'setup_status',
      'zotero_ai_summary_context',
      'zotero_apply_ai_summaries',
      'zotero_apply_artifact_note',
      'zotero_apply_citation_plan',
      'zotero_apply_close_reading_notes',
      'zotero_apply_dedupe_plan',
      'zotero_apply_fulltext_handoff',
      'zotero_apply_import_plan',
      'zotero_apply_metrics_plan',
      'zotero_apply_review_notes',
      'zotero_apply_semantic_tags',
      'zotero_attachment',
      'zotero_backfill_metrics',
      'zotero_bibliography',
      'zotero_cleanup_auto_tags',
      'zotero_create_items',
      'zotero_delete_items',
      'zotero_export',
      'zotero_find_available_pdf',
      'zotero_find_duplicates',
      'zotero_format_bibliography',
      'zotero_fulltext',
      'zotero_fulltext_context',
      'zotero_get_fulltext',
      'zotero_get_item',
      'zotero_groups',
      'zotero_import',
      'zotero_index',
      'zotero_list_collections',
      'zotero_list_tags',
      'zotero_lookup_identifiers',
      'zotero_manage_collections',
      'zotero_manage_tags',
      'zotero_saved_searches',
      'zotero_schema',
      'zotero_scholar',
      'zotero_search_items',
      'zotero_semantic_search',
      'zotero_semantic_tag_context',
      'zotero_semantic_tag_vocabulary',
      'zotero_styles',
      'zotero_sync',
      'zotero_sync_literature_project',
      'zotero_tag_audit',
      'zotero_tag_manager',
      'zotero_trash_items',
      'zotero_update_item',
      'zotero_whoami',
    ]);
  });

  it('calls zotero_search_items and returns structured content', async () => {
    const { client } = await connect();
    const res: any = await client.callTool({
      name: 'zotero_search_items',
      arguments: { q: 'deep learning' },
    });
    expect(res.isError).toBeFalsy();
    expect(res.structuredContent.items[0].title).toBe('Deep Learning');
    expect(res.content[0].text).toMatch(/Found 1 item/);
  });

  it('calls zotero_whoami', async () => {
    const { client } = await connect();
    const res: any = await client.callTool({ name: 'zotero_whoami', arguments: {} });
    expect(res.structuredContent.userID).toBe(19552201);
  });

  it('reads the zotero://collections resource', async () => {
    const { client } = await connect();
    const res: any = await client.readResource({ uri: 'zotero://collections' });
    const data = JSON.parse(res.contents[0].text);
    expect(data[0].data.name).toBe('Reading');
  });

  it('discovers tools via search_tools', async () => {
    const { client } = await connect();
    const res: any = await client.callTool({
      name: 'search_tools',
      arguments: { query: 'bibliography' },
    });
    const names = (res.structuredContent.tools as any[]).map((t) => t.name);
    expect(names).toContain('zotero_bibliography');
    expect(names).toContain('zotero_format_bibliography');
  });

  it('lists the workflow prompts', async () => {
    const { client } = await connect();
    const { prompts } = await client.listPrompts();
    const names = prompts.map((p) => p.name).sort();
    expect(names).toContain('zotero-literature-review');
    expect(names).toContain('zotero-cite');
    expect(names).toContain('zotero-semantic-tag');
    expect(names).toContain('zotero-ai-summary');
    expect(prompts.length).toBe(9);
  });

  it('renders a prompt with arguments', async () => {
    const { client } = await connect();
    const res: any = await client.getPrompt({
      name: 'zotero-cite',
      arguments: { item_keys: 'ABCD', style: 'IEEE' },
    });
    expect(res.messages[0].content.text).toMatch(/IEEE/);
  });
});

describe('MCP initialize handshake', () => {
  it('announces ai4s-literature-zotero, the same name setup_status reports', async () => {
    const server = createServer({
      config: { toolProfile: 'workbench', readOnly: false, oauth: { enabled: false } },
      logger: { debug() {}, info() {}, warn() {}, error() {} },
    } as any);
    const [clientT, serverT] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'test', version: '0.0.0' });
    await Promise.all([server.connect(serverT), client.connect(clientT)]);
    expect(client.getServerVersion()).toEqual({ name: SERVER_NAME, version: SERVER_VERSION });
    expect(SERVER_NAME).toBe('ai4s-literature-zotero');
  });
});
