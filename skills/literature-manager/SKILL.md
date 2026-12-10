---
name: literature-manager
description: >-
  Sync literature evidence into one Zotero collection: exact DOI/PMID/title-year
  updates, optional RIS, reviewable import plans, and dedupe. Apply approved
  plans through Zotero with receipts. Add compact Agent Tags, clean duplicate or
  unused tags, or requested one-sentence AI Summaries. Attach legal OA full
  texts via Find Available PDF and the Fulltext MCP handoff. Use for Zotero
  import, organization, semantic tags, tag cleanup, summaries, dedupe audits,
  or fulltext attach.
---

# Zotero Literature Manager

## Step 0: Check Your Tools

Before the first Zotero task in a conversation, call `setup_status` (from the
`ai4s-literature-zotero` server) with `wanted` set to `["zotero_save"]` when the
task writes to Zotero, and `language` (`zh` or `en`) to match the user.

If `setup_status` is not in your tool list, stop. Do not claim that basic
features work, do not try to build or install anything, and do not invent setup
steps. Tell the user, in the language they write in and without component
names: "My search tools are not connected yet." Then give one next action: use
the `xpolar-setup` skill, which connects them (and if that skill is missing too,
follow the route for their app in `INSTALL.md` in the plugin root). Re-check
afterwards and continue only if `setup_status` answers.

If it answers, read the `zotero_read` and `zotero_save` items. Reading the
library works through the Zotero desktop app without a key; saving needs a
Zotero Key. When the task writes and `zotero_save` is under Needs you, say so in
plain words and use the `xpolar-setup` skill to open the masked key page; never
ask for the key in chat. A key saved after the app started takes effect after a
restart. Never say "not configured". Do not write to Zotero until
`zotero_save` is under Works now.

Trust the status fields instead of probing. `zotero_whoami` reports
`write_channel` (a write-capable Zotero key and/or Zotero 10 desktop saving),
`profile`, `read_only`, `hidden_tools`, and the server identity
(`ai4s-literature-zotero` plus version); `setup_status` renders the same facts
as the three groups. Read them; do not test-write Zotero to find out what you
can do, and do not guess whether a merge or a save is possible.

Keep reads small and answers shorter. `zotero_search_items` and
`zotero_get_item` return concise projections by default; ask for
`response_format: "detailed"` only when the next step needs the full record
(a write's `version`, `collections`, or `tags`). Do not paste long tool
output or JSON back into the conversation: summarize the rows that matter,
and page with `start`/`limit` when `totalResults` exceeds one page. A simple
lookup needs one search call and one sentence, not the full workflow.

For exact presence checks ("is this paper already in the library?"), call the
read-only `zotero_lookup_identifiers` with a batch of DOIs and/or PMIDs
(bare `10.1038/...`, `doi:`-prefixed, or doi.org URLs; PMIDs bare or
`pmid:`-prefixed, up to 50 per call). It reports per identifier whether the
item exists, with the matching key, title, and itemType. Do not answer
presence questions by firing repeated keyword `zotero_search_items` queries:
keyword search can miss an exact ID and wastes calls. `plan-import` and the
project-sync path already deduplicate against the library on their own, so
this lookup is for reporting and confirmation before an import, not a gate
you must pass first.

The scripts below need the search helper too. If the `search` item is under
Needs you, ask once in plain words, and after a yes call
`install_search_helper` as the `literature-research` skill describes.

Every `uv run` in this skill stands for the command in `setup_status`'s
`search_helper.run`: use `run.posix` in bash or zsh and `run.powershell` in
PowerShell, then the rest of the line. It is a quoted full path when the
workbench downloaded the helper itself, and plain `uv run` when the computer
already had one.

TLS is verified by default. If a Zotero request fails with a certificate
error, the script's message carries the fix: export the organization's root
certificate as a PEM file and set `SSL_CERT_FILE` or `REQUESTS_CA_BUNDLE`.
Never suggest disabling verification; `LITERATURE_TLS_INSECURE=1` exists only
as an explicit, loudly warned override for trusted-network troubleshooting. Do not add the helper to PATH or install another copy.

## One-step entries that already exist

Do not wrap these in a longer flow or rebuild them with scripts:

- **Journal metrics backfill**: `zotero_backfill_metrics` with a collection key
  or item keys. The default mode is a no-write dry run; apply only after Frank
  approves the exact `plan_hash`.
- **Duplicate cleanup**: `zotero_find_duplicates` (read-only audit) then
  `zotero_apply_dedupe_plan` with the plan Frank confirmed. Final merges still
  happen only through that reviewed plan, never ad hoc.
- **Backfilling a PMID onto an existing item**: fetch the item with
  `zotero_get_item` (`response_format: "detailed"`), append one
  `PMID: <number>` line to `extra` while keeping every existing Extra line,
  then call `zotero_update_item` with `dry_run: true` and write only after Frank
  approves the diff. Never import a second copy of a paper that already exists
  just to carry its PMID.

## Overview
Use this skill to connect saved literature evidence with Frank's Zotero library
without letting Zotero replace source-database retrieval. Zotero is the
management and reuse layer; PubMed, OpenAlex, and a user-supplied Web of
Science export remain the evidence discovery layer. This skill does not browse
campus databases.

Default to a **low-friction user experience**. Engineering artifacts are safety
mechanisms, not user tasks: do not expose plan files, hashes, receipt paths, or
long JSON during the ordinary exact-ID project-sync path. Surface a compact
risk summary only when ambiguity, ownership conflict, destructive implications,
or a large create batch requires Frank's decision. This policy reduces token
and execution cost without weakening private version checks and receipts.

The hard rule is **No Evidence, No Conclusion**. A Zotero item proves that a
record exists in the library, not that the scientific claim is supported.

For every new import, consume the selected EasyScholar-enriched evidence by
default. The ordinary project-sync path automatically writes available latest
metrics for both creates and exact-ID reuses. It stores IF, 5-Year IF, JCR, and
CAS in versioned `AI4S-Metrics` Extra; all four render as colored metric
columns, while only current `JCR:*` and `CAS:*` values also become native
Zotero tags. Missing metrics and preprint skips are reported but do not block
bibliographic import. Existing-collection backfill runs only when Frank asks
for it explicitly.

## Dependencies
- `literature-research`: use first for search plans, raw retrieval, ranked
  evidence JSON/CSV, and the search-record `report.md`.
- `literature-writing`: use after Zotero matching when the user wants review,
  proposal, or manuscript prose with traceable citations.
- Do not browse campus-network or subscription databases. Web of Science
  arrives as a CSV/TSV export the user downloaded, imported by
  `literature-research`.

## User confirmation pauses

Do not chain natural-language search through Zotero import, Agent Tags,
fulltext, and writing in one uninterrupted pass. Honor the workbench pauses:

| Pause | This skill's duty |
| --- | --- |
| 2 | Before any new import / project sync from a ranked shortlist, confirm the user already chose import (or ask import / trim / stop). Artifacts stay in `ranked_all.json`, `report.md`, and selection/Priority files — do not paste the full list into chat. |
| 3 | After import (or sync) has written bibliographic records and Priority tags, **stop before Agent Tags**. Offer recommend/preview Agent Tags, fetch fulltext first, or stop. |
| 4 | After fulltext attach or when corpus status is known, hand off to `literature-writing`, which asks outline vs close-read vs stop. |

Skip a pause only when the user's request already answered that step (for
example “import these DOIs” or “attach PDFs only”). Sync never writes Agent
Tags; that remains the separate `zotero_apply_semantic_tags` path after Pause 3
and an explicit go-ahead on the preview.

## Quick Start
For a recurring deep-search project, prefer the high-level MCP tool
`zotero_sync_literature_project`. It keeps selected ranked evidence and one
AI4S-owned search-record Note in the same collection. The first sync binds the
project and requires a collection name; later runs need only the project slug
and reuse the binding to update the same Note. Omit a selection artifact only
when all ranked records are intended for the collection. Read
[project-sync.md](references/project-sync.md) for the risk boundaries. Do not
start sync until Pause 2 is satisfied.

The lower-level reviewed import-plan path remains available for explicitly
high-risk or standalone batch imports.

Before either new-import path, run the selected-only EasyScholar handoff from
`literature-research`. The display year is derived from the task search date
(`year - 1`; a 2026 task displays `IF(2025)`); the API response itself is
treated as latest and needs no metric-year configuration.

Create one reviewed import plan from explicitly selected stable evidence IDs.
`--select-id` (repeatable) and `--selection-json` accept the stable ID
(`doi:10.x/...`, `pmid:123`, `source:pubmed:123`), a bare DOI or doi.org URL,
or a PMID (`123` or `pmid:123`); each value must match exactly one record in
`--evidence`. Never edit `plan_hash` by hand: if the dry run reports a hash
mismatch, regenerate the plan with `plan-import` and dry-run it again.

```bash
uv run literature-manager/scripts/zotero_literature_manager.py plan-import \
  --evidence ranked_all.json \
  --selection-json selection.json \
  --project example-gene-cvd \
  --search-date 2026-07-12 \
  --collection-name "EXAMPLE-GENE cardiovascular disease" \
  --library-type user \
  --library-id 19552201 \
  --candidate-limit 50 \
  --priority-recommendations priority_recommendations.json \
  --output zotero_import_plan.json
```

Windows PowerShell equivalent:

```powershell
uv run literature-manager/scripts/zotero_literature_manager.py plan-import `
  --evidence ranked_all.json `
  --selection-json selection.json `
  --project example-gene-cvd `
  --search-date 2026-07-12 `
  --collection-name "EXAMPLE-GENE cardiovascular disease" `
  --library-type user `
  --library-id 19552201 `
  --candidate-limit 50 `
  --priority-recommendations priority_recommendations.json `
  --output zotero_import_plan.json
```

Local API matching is the default. Use `--zotero-items zotero_items.json` for
an offline snapshot. Use `--ris-output selected.ris` only when a portable manual
fallback is needed. If Local API is unavailable, stop unless the user explicitly
approves `--allow-unchecked-create`.

After reviewing the exact plan hash, dry-run and then apply it through
`zotero_apply_import_plan`. Apply mode requires the hash, receipt path, and a
write-capable Zotero Web API key.

To refresh IF/JCR/CAS metrics for items that already exist in a collection,
prefer the one-step MCP tool `zotero_backfill_metrics`. It needs no item
snapshot and no evidence file: it reads the items and their versions from the
Zotero cloud Web API (api.zotero.org), queries EasyScholar by journal name
with the locally configured key and shared cache, and builds the same hashed
plan internally.

1. Call it with `collection_key` (or selected `item_keys`) and no `mode`;
   the default is a no-write dry run. Review the returned update/skip counts,
   preprint skips, and the `plan_hash`.
2. Only after Frank approves the exact `plan_hash`, call again with
   `mode: apply`, `confirm_plan_hash`, and a `receipt_path`. Any version or
   EasyScholar data change makes the rebuilt hash differ and the apply is
   refused; re-run the dry run and confirm the new hash.
3. Pass `plan_path` in the dry run if Frank wants to inspect the plan JSON.

Do not hand-assemble the old `fetch-items --local` snapshot plus
`plan-easyscholar-metrics-backfill` chain for this anymore: the one-step tool
uses the same EasyScholar client, cache, and reviewed `executeMetricsPlan`
apply path. The MCP writes the year-specific payload into `Extra` and
synchronizes only current `JCR:*`/`CAS:*` tags; it preserves all other tags
and user Extra text.

The CSV path remains for metrics that come from an audited spreadsheet (for
example a reviewed Web of Science export) instead of EasyScholar. Create a
metrics-only backfill plan from an item snapshot and that audited CSV:

```bash
uv run literature-manager/scripts/zotero_literature_manager.py plan-metrics-backfill \
  --zotero-items zotero_items.json \
  --journal-metrics reviewed_jcr_cas_2026.csv \
  --metrics-year 2026 \
  --source-label reviewed-jcr-cas-2026 \
  --library-type user --library-id 19552201 \
  --output zotero_metrics_plan.json
```

Review the saved plan, call `zotero_apply_metrics_plan` with `mode: dry_run`,
then approve the exact `plan_hash` before calling `mode: apply`. The MCP writes
the year-specific payload into `Extra` and synchronizes only current
`JCR:*`/`CAS:*` tags; it preserves all other tags and user Extra text.

## OA-First Fulltext Attach

When selected items already exist in Zotero (typically after import or project
sync) and Frank wants their full texts, attach PDFs in this order:

1. Start with Zotero’s **Find Available PDF (Workbench)** item menu or call
   `zotero_find_available_pdf` with the selected item keys. The tool uses
   Zotero Desktop’s resolvers and asks for confirmation. Successful PDFs land
   in Zotero storage (for example `…/Zotero/storage/<attachmentKey>/`), not in
   a user output directory; found items include `storage_path` when the add-on
   can resolve it, otherwise `path_applied: false` with `path_skipped_reason`.
   If it reports a clean skip because Zotero or the add-on is unavailable,
   continue with step 2.
2. Call `zotero_fulltext_context` for items still missing PDFs. Confirm the
   exact parent DOI and title. A known PMID may help the institutional resolver
   but cannot qualify a parent for automatic attachment.
3. Call `fulltext_fetch_submit` with `route_policy: oa_only`, a fresh 64-hex
   `request_id`, and one record per item (`evidence_id`, `zotero_item_key`,
   `doi`, `title`, `item_type`; optional `pmid`, `arxiv_id`, or
   `repository_id`). An identifier is always required; optional
   `candidate_urls` are explicit manual OA PDF links and may allow a
   title-only (`weak_title`) identity match. Poll `fulltext_job_status`
   until it reaches a terminal state.
4. If a configured institutional route is needed, check `fulltext_capabilities`.
   `fulltext_session_open` can open the user’s configured gateway. Report the
   browser result separately from the job. Sign-in cookies stay in the browser.
   For cookie-only access, use the browser or Zotero Find Available PDF. If
   campus VPN or IP access may have changed, submit only the unverified items
   with a **new** `request_id` and `route_policy: oa_then_institutional`.
   The same ID returns the existing job.
5. For any `complete` or `partial` job with a handoff, call
   `zotero_apply_fulltext_handoff` with the ID and hash from that job status.
   For a partial job, also report any next action for unverified records.

Use the institution’s own resolver configuration and keep resolver addresses
out of suggestions. If the job reports a rate-limit warning, report it and
wait for the host cooldown or request budget to reset.

For Agent Tags, read [semantic-tags.md](references/semantic-tags.md). Honor
**Pause 3** after import/sync and Priority tags: short status (collection,
import receipt path, Priority summary) and options —

1. **Recommend / preview Agent Tags next** (often the default when the user
   asked for tagging) — call `zotero_semantic_tag_context`, reconcile at most
   four English tags per item against the library vocabulary, show a compact
   preview (or a short sidecar file), then wait for an explicit go-ahead
   before `zotero_apply_semantic_tags`.
2. **Fetch fulltext first** — run the OA-First Fulltext Attach sequence below,
   then return to tagging or hand off to writing.
3. **Stop here** — leave import + Priority as-is; no Agent Tags and no
   fulltext yet.

The apply tool replaces only `AI4S:Semantic:*`, removes `type: 1` automatic
tags on the same items, preserves every other tag, and saves an internal
hashed plan plus receipt (no separate `plan_hash` round). Still never call it
in the same uninterrupted turn as import unless the user already asked to
apply tags, and never auto-write tags during `zotero_sync_literature_project`.

When Frank asks to find, merge, rename, or delete duplicate or unused tags,
use `zotero_tag_manager` in that same reference. Scan, plan, dry-run, then
apply only with the confirmed plan hash. Do not perform that cleanup with
`zotero_manage_tags`: item add/remove does not update the semantic vocabulary.

For AI Summary metadata, read [ai-summaries.md](references/ai-summaries.md).
Run it only after the user explicitly asks for per-paper summaries. Call
`zotero_ai_summary_context`, write exactly one Chinese sentence by default from
only each returned title and abstract, then call `zotero_apply_ai_summaries`.
Ordinary import, project sync, metrics, Agent Tags, and report updates must not
trigger it. Default `missing` mode fills only absent values; use `refresh` only
when the user explicitly asks to regenerate or overwrite existing summaries.

The older match/sync path remains available for records already in Zotero.

Fetch Zotero items from the local desktop API:

```bash
uv run literature-manager/scripts/zotero_literature_manager.py fetch-items \
  --local \
  --library-type user \
  --library-id 123456 \
  --limit 200 \
  --output zotero_items.json
```

Match `literature-research` ranked evidence against Zotero:

```bash
uv run literature-manager/scripts/zotero_literature_manager.py match-evidence \
  --evidence ranked_all.json \
  --zotero-items zotero_items.json \
  --min-score 0.8 \
  --output zotero_match.json
```

Audit likely duplicate Zotero records before collection sync:

```bash
uv run literature-manager/scripts/zotero_literature_manager.py dedupe-library \
  --zotero-items zotero_items.json \
  --min-title-score 0.92 \
  --output zotero_duplicates.json
```

Prepare a collection/tag/note sync plan:

```bash
uv run literature-manager/scripts/zotero_literature_manager.py plan-sync \
  --matches zotero_match.json \
  --project example-gene-cvd \
  --search-date 2026-07-10 \
  --collection-name "EXAMPLE-GENE cardiovascular disease" \
  --collection-key ABCD1234 \
  --tag domain:cardiovascular-disease \
  --output zotero_sync_plan.json
```

Always inspect `zotero_sync_plan.json` before applying. Use dry-run first:

```bash
uv run literature-manager/scripts/zotero_literature_manager.py apply-sync \
  --sync-plan zotero_sync_plan.json \
  --library-type user \
  --library-id 123456 \
  --dry-run \
  --output zotero_sync_dry_run.json
```

## Duplicate Item Records
Use the MCP dedupe pipeline for duplicate Zotero records; never invent a key
list and trash it yourself.

1. Call `zotero_find_duplicates` (read-only) with the batch `collection_key`
   or import `tag` and an explicit `limit`. It saves an auditable JSON report
   and never modifies Zotero.
2. Call `zotero_apply_dedupe_plan` with `mode: "dry_run"` and the report
   path. The dry run re-checks read-only that every key still exists, reports
   current versions and batch membership, and returns a `plan_hash`ed merge
   plan: the retained master, the keys to merge in, what the native merge
   keeps (child attachments and notes, the tag and collection unions, and
   relations including `dc:replaces`), and which merged-away items would move
   to the trash (recoverable; permanent deletion is forbidden). Clusters whose
   recommended master is outside the batch get an add-master-to-collection
   step first.
3. Show the plan and its `plan_hash` to Frank for approval. Do not execute
   anything before he approves.
4. `mode: "apply"` requires the approved `expected_plan_hash` and executes via
   the desktop plugin: it saves and validates the plan file, sends a
   `native-merge` job through the plugin jobs channel, and Zotero shows a
   confirmation dialog listing each cluster (master, merge-ins,
   add-to-collection step). Only after the user agrees does the plugin run
   `Zotero.Items.merge` natively; merged-away items go to the trash
   (recoverable; permanent deletion is forbidden). Apply returns `complete`,
   `rejected`, or `failed`. Execution is restricted to the smoke-test
   collection `AI4S-smoke-sync-20261126` (`334VW86H`); apply refuses any other
   batch collection, and the plugin guards the same key again. If the plugin is
   not running, apply fails clearly and the job stays pending; a retry reuses
   it. Never fall back to trashing items by hand. `zotero_trash_items` and
   `zotero_delete_items` are not part of the workbench profile.

## Utility Scripts
Use `scripts/zotero_literature_manager.py` for repeatable work. All subcommands
write outputs to files and print only short status messages.
Examples using `\` continuation are Bash commands; use a PowerShell backtick
or place the same arguments on one line on Windows.

- `fetch-items`: fetch Web API or Local API library/collection items to JSON.
  Use explicit `--limit`; do not imply that a capped export is complete.
- `match-evidence`: compare ranked evidence to Zotero items by DOI, PMID, and
  title-year similarity. Output matched and unmatched records.
- `dedupe-library`: report likely duplicate Zotero records by DOI, PMID, and
  title-year similarity. It never modifies the library.
- `plan-import`: convert explicitly selected ranked evidence into one hashed
  create/reuse/check/skip plan; normalize source-database publication types
  into per-item `AI4S:ArticleType:*` tags; optionally consume report-stage
  Priority recommendations and export create actions to RIS. Available
  EasyScholar metrics are embedded for both create and reuse actions by
  default, using the search-date-derived display year.
- `plan-sync`: legacy lower-level path that turns a match report into a
  reviewable collection/tag/note plan.
- `apply-sync`: apply an approved plan to existing Zotero items. It updates only
  tags and collections through the Web API. Local API writes are rejected. Use
  `--dry-run` unless the user explicitly approves the exact plan.
- `plan-metrics-backfill`: make a no-write, hashed IF/JCR/CAS patch plan using
  unique ISSN matches (print, electronic, or linking), followed by an exact
  normalized journal title or abbreviation fallback. The plan uses an audited
  CSV and a versioned Zotero item snapshot and records the match in `reason_codes`.
Read `references/project-sync.md` for recurring report-and-evidence collection
sync. Read `references/sync-schema.md` when interpreting lower-level match/sync JSON. Read
`references/zotero-api-notes.md` before live API writes, local API work, MCP
integration, or rate-limit troubleshooting. Read `references/import-contract.md`
for import-plan and receipt decisions. Read `references/semantic-tags.md` for
Agent vocabulary, the tag manager, and automatic-apply boundaries. Read
`references/ai-summaries.md` for explicit triggering, sentence evidence, and
the `AI4S-Summary` Extra contract.

## Workflow
1. Confirm the evidence source. If there is no ranked evidence file, run
   `literature-research` first (including its Pause 1 / Pause 2).
2. **Pause 2**: if a ranked shortlist is new and the user has not already
   chosen import, stop with import this shortlist / trim first / stop. Do not
   write Zotero yet.
3. For a recurring report project, use `zotero_sync_literature_project` with
   the search-record `report.md`, EasyScholar-enriched ranked evidence, project
   slug, and search date. Exact DOI/PMID operations and available create/reuse
   metrics use local identifier matching over Web API lists and return a compact result.
   Sync writes Priority when recommendations are present; it does **not** write
   Agent Tags.
4. On `needs_review`, `large-create-batch`, or
   `previously-synced-would-create`, stop and ask the user before retrying.
   Never automatically supply `confirm_review_id` in the same turn. Show the
   collection name/key, proposed create count, and previously synced IDs.
   Only a large-create batch can resume after explicit user approval;
   previously synced creates and identity/ownership conflicts require resolution.
5. For lower-level work, export or fetch Zotero items to `zotero_items.json`. Prefer local API for a
   desktop library and Web API for synced/group libraries.
6. Run `dedupe-library` if the user asked for library cleanup or if duplicate
   records would affect collection/tag decisions.
7. Run `match-evidence` and inspect unmatched records. DOI or PMID matches are
   strong; title-year fuzzy matches require human review.
8. Run `plan-sync` with project, search date, collection, and tag metadata.
9. Inspect the sync plan. Resolve collection keys and remove bad matches before
   writing.
10. Run `apply-sync --dry-run`; only then run a non-dry write if Frank approved
   the exact plan.
11. For an explicitly requested refresh of existing items or collections,
    call `zotero_backfill_metrics` with the collection key (or item keys) —
    the default mode is a no-write dry run. Inspect the update/skip counts,
    then apply only after Frank approves the exact `plan_hash`. Use the CSV
    `plan-metrics-backfill` path only when the metrics come from an audited
    spreadsheet, and `zotero_apply_metrics_plan` to execute that saved plan.
12. **Pause 3**: after import/sync and Priority tags, stop before Agent Tags.
    Offer recommend/preview Agent Tags / fetch fulltext first / stop. Only when
    the user chooses tagging, run the semantic-tag workflow (preview, then
    explicit go-ahead, then apply). Re-read context on any vocabulary or item
    version conflict. A tags-only request on an existing collection may skip
    straight to this workflow.
13. When Frank asks to clean duplicate or unused tags, call `zotero_tag_manager`:
    `scan` (and `unused` when looking for zero-use tags), then `plan` with the
    vocabulary revision, `apply` with `mode: dry_run`, and `apply` only after
    Frank confirms that exact `plan_hash`. A merge folds the loser into the
    winner's vocabulary aliases and retags items in the same receipt.
14. Only when the user explicitly requests AI Summary metadata, run context then
   apply for named items or a collection. Default to Chinese and `missing` mode;
   skip records without abstracts and never infer from the title alone.
15. When Frank asks for full texts of selected items (including from Pause 3),
   run the Open-Access Fulltext Attach sequence: Find Available PDF through the
   desktop add-on first, then the OA-first Fulltext MCP job and its reviewed
   handoff. Afterward, give a short fulltext status (receipt/job paths, counts)
   and hand off to `literature-writing` for **Pause 4** (outline vs close-read
   vs stop) when prose is in scope.
16. Hand `zotero_match.json` or `zotero_sync_plan.json` to `literature-writing`
   when drafting prose — after Pause 4, not in the same uninterrupted import
   pass.

For new imports, use `plan-import`, inspect the plan/hash, run MCP dry-run,
obtain explicit approval, apply to a receipt, then run the read-only duplicate
audit. PubMed `PublicationType` and Web of Science `Document Type` values are
projected into native Zotero tags such as `AI4S:ArticleType:Review`; Zotero's
broad `itemType` remains citation-oriented, so a journal Letter is not converted
to the personal-correspondence `letter` item type. Confirmed duplicate merges
stay in Zotero Desktop.

When `priority_recommendations.json` is present, selected records default to
`AI4S:Priority:1`; explicit Priority 2/3 promotions are carried into the hashed
action with reason codes and sidecar SHA-256. Ordinary imports preserve existing
valid Priority tags. Recurring project sync may refresh its own tracked
Priority when the recommendation changes and the live tag still equals its
last managed value. Untracked tags and manual overrides are preserved; changing
those requires Frank's explicit re-rating request.

`zotero_sync_literature_project` does not write Agent Tags. After Pause 3, when
the user chooses recommend/preview (or for an existing collection they asked to
tag), reconcile proposals with `zotero_semantic_tag_context` against the
persistent vocabulary, show the preview, wait for go-ahead, then call
`zotero_apply_semantic_tags`. Final tags use `AI4S:Semantic:<canonical English>`;
each item receives zero to four, or at most two without an abstract and never a
metadata-only mechanism tag. There is no `semantic_tag_candidates.json` draft
path.

## MCP and API Boundary
A Zotero MCP server is optional runtime convenience. Do not make MCP state the
only source of truth. Preserve JSON exports, match reports, and sync plans so a
future agent can audit what was matched and changed.

For lightweight project sync, the search-record `report.md` and ranked evidence
remain the source of truth. Private MCP state stores only reconstructible Zotero bindings,
content hashes, and receipts; report ownership tags support recovery without
user-facing plan files.

Do not commit API keys, library export files containing private PDFs/notes,
cookies, local Zotero database files, or unpublished project annotations.

## Rate Limiting
Zotero Web API clients must handle `Backoff` and `429 Too Many Requests`
responses and reduce concurrency. The bundled script defaults to one Web API
request per second with file-lock coordination, honors `Backoff` and
`Retry-After`, retries transient 5xx errors, and raises `RateLimitError` after
repeated 429 responses. Local API mode disables the artificial delay.

## Common Mistakes
- Do not treat Zotero as a substitute for PubMed/WoS/arXiv retrieval.
- Do not continue from import straight into Agent Tags, fulltext, and writing
  without Pause 3 (and Pause 4 in `literature-writing`). Do not let project
  sync write Agent Tags.
- Do not import or tag unmatched records without reviewing DOI/PMID/title-year
  evidence.
- Do not trash or delete duplicate Zotero records from a key list you made up.
  Run `zotero_find_duplicates`, dry-run `zotero_apply_dedupe_plan`, show the
  `plan_hash` to Frank, and let Zotero's native merge execute; merged-away
  items only ever move to the trash and can be restored. `zotero_trash_items`
  and `zotero_delete_items` are not part of the workbench profile.
- Do not run ambiguous, destructive, or broad lower-level library writes
  without a saved plan and dry-run output. Exact-ID recurring project sync is a
  narrow exception: it adds without removing, updates only its AI4S-owned report
  Note, and keeps its plan/receipt internal. Agent semantic tagging is another
  narrow write path: after Pause 3 and an explicit preview go-ahead, its MCP
  tool creates the plan and receipt internally and can modify only the semantic
  namespace plus Zotero automatic tags on processed items.
- Do not generate AI Summary during import, project sync, metrics, Agent Tags,
  or report updates. An explicit user request is required, and the apply tool
  may modify only the unique `AI4S-Summary` Extra block.
- Do not fail the fulltext task when Zotero Desktop is not running:
  `zotero_find_available_pdf` reports a clean skip, and the legal-OA Fulltext
  MCP path continues without it. Do not attach or replace PDFs by hand; the
  two reviewed paths (Find Available PDF inside Zotero, the verified fulltext
  handoff) both skip items that already have a file PDF.
- Do not submit fulltext records whose exact parent DOI you have not confirmed
  with `zotero_fulltext_context`, and never apply a handoff whose
  `handoff_hash` did not come from the same job's `fulltext_job_status`
  result. Do not retry a host the job message says was paused after HTTP
  403/429, and never suggest or configure PDF resolvers (including unofficial
  shadow-library addresses) for the user — Zotero resolver settings are
  Frank's own choice.
- Do not turn `check` records into creates or reuses without human resolution.
- Do not infer Article Type from a title or abstract when structured source
  metadata is absent; leave it empty or obtain reviewed source metadata first.
- Do not overwrite an existing `AI4S:Priority:1|2|3` tag during ordinary
  imports. Priority is reading/use priority, not evidence quality.
- Do not create a new canonical Agent Tag when an accurate vocabulary alias
  exists, copy source-database keyword lists, or remove manual user tags.
- Do not merge, rename, or delete tags with `zotero_manage_tags`. Use
  `zotero_tag_manager` so the plan, the items, and the semantic vocabulary
  move together. Never drop a user tag, `AI4S:Priority:1|2|3`,
  `AI4S:ArticleType:*`, `JCR:*`, or `CAS:*` tag that the confirmed plan does
  not name.
- Do not overwrite Abstract, create a child Note, or turn an AI Summary sentence
  into a native Zotero tag. Without an abstract, skip instead of guessing.
