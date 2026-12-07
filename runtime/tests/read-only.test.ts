import { describe, it, expect } from 'vitest';
import { z } from 'zod';
import { tools } from '../src/tools/index.js';
import { listHiddenTools, selectActiveTools } from '../src/server.js';

// Mirrors the read-only filter in src/server.ts.
const readOnlyTools = tools.filter(
  (t) => t.annotations?.readOnlyHint === true || t.name === 'zotero_index',
);
const names = readOnlyTools.map((t) => t.name);

describe('read-only mode tool set', () => {
  it('keeps the read/discovery tools', () => {
    for (const t of [
      'zotero_whoami',
      'zotero_search_items',
      'zotero_get_item',
      'zotero_schema',
      'zotero_bibliography',
      'zotero_scholar',
      'zotero_semantic_search',
      'search_tools',
      'zotero_list_tags',
      'zotero_list_collections',
      'zotero_get_fulltext',
      'zotero_fulltext_context',
      'zotero_tag_audit',
      'zotero_ai_summary_context',
      'review_passages',
      'review_evidence_list',
      'review_outline_check',
    ]) {
      expect(names).toContain(t);
    }
  });

  it('excludes every library-mutating tool', () => {
    for (const t of [
      'zotero_create_items',
      'zotero_update_item',
      'zotero_trash_items',
      'zotero_delete_items',
      'zotero_manage_collections',
      'zotero_manage_tags',
      'zotero_tag_manager',
      'zotero_saved_searches',
      'zotero_attachment',
      'zotero_import',
      'zotero_apply_import_plan',
      'zotero_backfill_metrics',
      'zotero_apply_ai_summaries',
      'zotero_apply_review_notes',
    ]) {
      expect(names).not.toContain(t);
    }
  });
});

const closeReadingLocalTools = [
  'close_reading_annotations', 'close_reading_prepare', 'close_reading_text', 'close_reading_submit',
  'close_reading_get', 'close_reading_import_notes', 'close_reading_promote',
];

describe('workbench tool profile', () => {
  const config = { toolProfile: 'workbench', readOnly: false, oauth: { enabled: false } } as any;

  it('exposes 46 workbench tools, including the three setup tools', () => {
    expect(selectActiveTools(config).map((tool) => tool.name)).toEqual([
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
      'zotero_find_duplicates',
      'zotero_apply_dedupe_plan',
      'zotero_apply_import_plan',
      'zotero_apply_metrics_plan',
      'zotero_backfill_metrics',
      'zotero_apply_fulltext_handoff',
      'zotero_apply_citation_plan',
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
      ...closeReadingLocalTools.slice(0, 5),
      'zotero_apply_close_reading_notes',
      ...closeReadingLocalTools.slice(5),
    ]);
  });

  it('does not offer the local setup page in a remote (OAuth) deployment', () => {
    const remote = selectActiveTools({ ...config, oauth: { enabled: true } } as any).map((tool) => tool.name);
    expect(remote).not.toContain('open_setup');
    expect(remote).not.toContain('install_search_helper');
    expect(remote.filter((name) => name.startsWith('review_'))).toEqual([]);
    expect(remote).not.toContain('zotero_apply_review_notes');
    for (const tool of [...closeReadingLocalTools, 'zotero_apply_close_reading_notes']) {
      expect(remote).not.toContain(tool);
    }
    expect(remote).toContain('setup_status');
    // Negative control: the same filter keeps it when OAuth is off.
    expect(selectActiveTools({ ...config, oauth: { enabled: false } } as any).map((tool) => tool.name)).toContain('open_setup');
  });

  it('removes the write tool when combined with read-only mode', () => {
    const names = selectActiveTools({ ...config, readOnly: true }).map((tool) => tool.name);
    expect(names).not.toContain('zotero_apply_import_plan');
    expect(names).not.toContain('zotero_apply_metrics_plan');
    expect(names).not.toContain('zotero_backfill_metrics');
    expect(names).not.toContain('zotero_find_available_pdf');
    expect(names).not.toContain('zotero_apply_citation_plan');
    expect(names).not.toContain('zotero_apply_semantic_tags');
    expect(names).not.toContain('zotero_cleanup_auto_tags');
    expect(names).not.toContain('zotero_semantic_tag_vocabulary');
    expect(names).not.toContain('zotero_tag_manager');
    expect(names).not.toContain('zotero_sync_literature_project');
    expect(names).not.toContain('zotero_apply_ai_summaries');
    expect(names).not.toContain('zotero_apply_review_notes');
    expect(names).toContain('zotero_semantic_tag_context');
    expect(names).toContain('zotero_ai_summary_context');
    expect(names).toContain('zotero_fulltext_context');
    expect(names).toContain('zotero_list_collections');
    expect(names).not.toContain('zotero_apply_dedupe_plan');
    // The three setup tools stay: they never touch the library.
    expect(names).toContain('setup_status');
    expect(names).toContain('open_setup');
    expect(names).toContain('install_search_helper');
    for (const tool of [
      'review_project_init', 'review_corpus_build', 'review_passages',
      'review_evidence_add', 'review_evidence_list', 'review_evidence_update', 'review_evidence_remove',
      'review_outline_check', 'review_verify_draft', 'review_export',
    ]) {
      expect(names).toContain(tool);
    }
    expect(names).not.toContain('zotero_apply_close_reading_notes');
    expect(names).toEqual(expect.arrayContaining(closeReadingLocalTools));
    expect(names).toHaveLength(30);
  });

  it('offers close-reading browsing and local promotion with read-only Zotero access', () => {
    const active = selectActiveTools({ ...config, readOnly: true });
    const passages = active.find((tool) => tool.name === 'review_passages')!;
    expect(passages.annotations?.readOnlyHint).toBe(true);
    expect(z.object(passages.inputSchema).safeParse({ slug: 'test-review', source: 'close_reading' }).success).toBe(true);
    const promote = active.find((tool) => tool.name === 'close_reading_promote')!;
    expect(promote.annotations?.readOnlyHint).toBe(false);
  });
});

describe('listHiddenTools: what setup_status tells the user is hidden', () => {
  const fullConfig = { toolProfile: 'full', readOnly: false, oauth: { enabled: false } } as any;

  it('hides nothing in the default full profile', () => {
    expect(listHiddenTools(fullConfig)).toEqual([]);
  });

  it('lists exactly the non-workbench tools when the profile is workbench', () => {
    const hidden = listHiddenTools({ ...fullConfig, toolProfile: 'workbench' });
    const names = hidden.map((t) => t.name);
    expect(hidden.every((t) => t.reason === 'workbench_profile')).toBe(true);
    for (const name of ['zotero_create_items', 'zotero_delete_items', 'zotero_trash_items', 'zotero_update_item', 'zotero_schema', 'zotero_scholar', 'zotero_semantic_search']) {
      expect(names).toContain(name);
    }
    // The policy pair the order calls out: bare trash/delete stay out of the
    // workbench profile by design, and the listing says so.
    expect(names).toContain('zotero_trash_items');
    expect(names).toContain('zotero_delete_items');
    // Nothing active is ever listed as hidden.
    const active = new Set(selectActiveTools({ ...fullConfig, toolProfile: 'workbench' } as any).map((t) => t.name));
    expect(names.every((n) => !active.has(n))).toBe(true);
  });

  it('attributes write tools to read-only mode, not to the profile', () => {
    const hidden = listHiddenTools({ ...fullConfig, readOnly: true });
    const byName = new Map(hidden.map((t) => [t.name, t.reason]));
    expect(byName.get('zotero_create_items')).toBe('read_only');
    expect(byName.get('zotero_update_item')).toBe('read_only');
    expect(byName.get('zotero_apply_import_plan')).toBe('read_only');
    expect(byName.get('zotero_apply_review_notes')).toBe('read_only');
    expect(byName.get('zotero_apply_close_reading_notes')).toBe('read_only');
    // zotero_index is deliberately kept in read-only mode, so it is not hidden.
    expect(byName.has('zotero_index')).toBe(false);
    // The local setup tools stay in read-only mode.
    expect(byName.has('open_setup')).toBe(false);
    expect(byName.has('install_search_helper')).toBe(false);
  });

  it('attributes the local-only tools to a remote deployment', () => {
    const hidden = listHiddenTools({ ...fullConfig, oauth: { enabled: true } });
    const byName = new Map(hidden.map((t) => [t.name, t.reason]));
    expect(byName.get('open_setup')).toBe('remote_deployment');
    expect(byName.get('install_search_helper')).toBe('remote_deployment');
  });

  it('a workbench profile plus read-only lists both reasons without overlap', () => {
    const hidden = listHiddenTools({ ...fullConfig, toolProfile: 'workbench', readOnly: true });
    const names = hidden.map((t) => t.name);
    expect(new Set(names).size).toBe(names.length);
    expect(names.filter((_, i) => hidden[i]?.reason === 'workbench_profile')).toContain('zotero_create_items');
    const readOnlyHidden = hidden.filter((t) => t.reason === 'read_only').map((t) => t.name);
    // Tools that are in the workbench profile but not read-only-safe.
    expect(readOnlyHidden).toContain('zotero_tag_manager');
    expect(readOnlyHidden).toContain('zotero_apply_ai_summaries');
    expect(readOnlyHidden).not.toContain('zotero_create_items');
  });
});
