import { describe, expect, it } from 'vitest';
import { filterToolDescription } from '../../src/lib/tool-profiles.js';
import { listHiddenTools, selectActiveTools } from '../../src/server.js';
import { tools } from '../../src/tools/index.js';

describe('filterToolDescription (#39)', () => {
  it('rewrites hidden tool names under the workbench profile', () => {
    const hidden = new Set(['zotero_manage_tags', 'zotero_list_tags', 'zotero_tag_audit']);
    const description =
      'Do not use this for item-level add/remove (zotero_manage_tags), plain listing (zotero_list_tags), tier coverage (zotero_tag_audit).';
    const filtered = filterToolDescription(description, hidden);
    expect(filtered).not.toContain('zotero_manage_tags');
    expect(filtered).not.toContain('zotero_list_tags');
    expect(filtered).not.toContain('zotero_tag_audit');
    expect(filtered).toMatch(/setup_status\.hidden_tools/u);
  });

  it('leaves descriptions alone when the named tools are visible', () => {
    const description = 'Prefer zotero_tag_manager for hygiene.';
    expect(filterToolDescription(description, new Set())).toBe(description);
  });

  it('strips hidden cross-references from workbench-visible tool descriptions', () => {
    const config = { toolProfile: 'workbench', readOnly: false, oauth: { enabled: false } } as any;
    const hidden = new Set(listHiddenTools(config).map((tool) => tool.name));
    expect(hidden.has('zotero_manage_tags')).toBe(true);
    const tagManager = selectActiveTools(config).find((tool) => tool.name === 'zotero_tag_manager')
      ?? tools.find((tool) => tool.name === 'zotero_tag_manager')!;
    const description = filterToolDescription(tagManager.description, hidden);
    expect(description).not.toContain('zotero_manage_tags');
    expect(description).not.toContain('zotero_list_tags');
    expect(description).not.toContain('zotero_tag_audit');
  });
});
