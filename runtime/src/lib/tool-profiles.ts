// Pure types for tools hidden by the active profile. The selection logic lives
// in server.ts (WORKBENCH_TOOL_NAMES, LOCAL_ONLY_TOOLS, selectActiveTools);
// this module exists so registry.ts can reference the type without a cycle.

export type HiddenToolReason =
  /** Not in the `workbench` tool profile. */
  | 'workbench_profile'
  /** Removed because ZOTEUS_READ_ONLY=true filters write tools. */
  | 'read_only'
  /** A remote (OAuth) deployment has no local machine to act on. */
  | 'remote_deployment';

export interface HiddenToolInfo {
  name: string;
  reason: HiddenToolReason;
}

const TOOL_NAME = /\bzotero_[a-z0-9_]+|review_[a-z0-9_]+|close_reading_[a-z0-9_]+|fulltext_[a-z0-9_]+|setup_status|open_setup|install_search_helper|search_tools|onboarding_pairing_code\b/g;

/**
 * #39: rewrite cross-references to tools hidden by the active profile so agents
 * are not told to call tools that are not currently exposed.
 */
export function filterToolDescription(
  description: string,
  hiddenNames: ReadonlySet<string>,
  fallback = 'the tools exposed by the current profile (see setup_status.hidden_tools)',
): string {
  if (!hiddenNames.size) return description;
  let touched = false;
  const rewritten = description.replace(TOOL_NAME, (name) => {
    if (!hiddenNames.has(name)) return name;
    touched = true;
    return fallback;
  });
  if (!touched) return description;
  return `${rewritten} If the current profile does not expose a named helper, use ${fallback} instead.`;
}
