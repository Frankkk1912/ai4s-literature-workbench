# Literature Metrics for Zotero

`literature-metrics` is a Zotero Desktop add-on for the AI4S literature
workflow. It is the presentation layer only: it never downloads journal
metrics, edits a Zotero item, or accesses an API key.

The companion `literature-manager` and `literature-zotero-mcp` workflow will
write audited `AI4S-Metrics` data into the Zotero `Extra` field. This add-on
reads that data and adds year-specific columns to Zotero's main item tree:

- `Priority` — an interactive one-to-three-star rating backed by user-owned
  native tags `AI4S:Priority:1` through `AI4S:Priority:3`.
- `Article Type` — sortable semantic chips read from native namespaced tags
  such as `AI4S:ArticleType:Review` and `AI4S:ArticleType:Clinical Trial`.
- `Agent Tags` — compact English semantic chips read from reusable,
  Agent-managed `AI4S:Semantic:*` tags. The add-on only displays them; the
  companion MCP owns vocabulary validation, automatic-tag cleanup, plans, and
  receipts.
- `AI Summary` — one Chinese sentence by default, read from the versioned
  `AI4S-Summary` Extra block. The cell stays on one line, the tooltip shows the
  full sentence, and changed title/abstract inputs receive a stale warning.
- `IF(YYYY)` — numeric sorting with five visual bands: `<5`, `5–<10`,
  `10–<20`, `20–<40`, and `≥40`.
- `5-Year IF(YYYY)` — the same numeric sorting and visual bands for five-year IF.
- `JCR(YYYY)` — colored Q1–Q4 labels with explicit ordinal sorting.
- `CAS(YYYY)` — colored 1区–4区 labels with explicit ordinal sorting.
- `Journal Metrics` — compact, single-line semantic chips such as `医学1区`,
  `TOP`, `ESI 临床医学`, and `EI`, using the latest verified metric year.
- `Citations` — the latest explicitly requested Semantic Scholar citation snapshot.

Columns for years present in managed payloads coexist. Zotero's normal column
picker controls which years are visible; when the final managed payload for a
year is removed, the add-on removes that obsolete year's columns without
overwriting item metadata.

## Current scope

The add-on registers only years found in managed `AI4S-Metrics:` payloads. A
calendar/retrieval year never creates an IF/JCR/CAS column by itself. New years
are discovered as items are added or modified. `Citations` appears after an explicitly requested Semantic Scholar
citation refresh; it never refreshes in the background. The metrics plan/apply path in
`literature-manager` and `literature-zotero-mcp` is the only supported write
path; until a reviewed plan has been applied, the add-on correctly displays
only manually or test-populated `AI4S-Metrics` blocks.

The required `Extra` block is a single line:

```text
AI4S-Metrics: {"schema_version":2,"by_year":{"2025":{"impact_factor":12.4,"impact_factor_5y":13.1,"jcr_zone":"Q1","cas_zone":"1区","publication_metrics":[{"code":"cas_major","value":"医学1区"},{"code":"cas_top","value":true}],"retrieved_at":"2026-07-16","source_label":"easyscholar-2025","source_sha256":"..."}}}
```

Other `Extra` text is outside the managed block and is ignored by this add-on.

AI Summary uses a separate managed line:

```text
AI4S-Summary: {"schema_version":1,"text":"该研究……。","language":"zh-CN","basis":"title-abstract","title_sha256":"…","abstract_sha256":"…","generated_at":"2026-07-21T00:00:00Z"}
```

The add-on computes the same normalized title/abstract SHA-256 hashes as the
MCP. A mismatch displays `⚠` and a stale tooltip but never triggers generation
or a write. The sentence remains metadata and is not copied into Zotero's
native tag system.

Article types deliberately use Zotero's native tags rather than the metrics
payload. This makes them editable and filterable in Zotero's tag selector. The
add-on strips the managed prefix in the item-tree column, shows at most two
chips plus an overflow count, and keeps the full list in the cell tooltip:

```text
AI4S:ArticleType:Systematic Review
AI4S:ArticleType:Meta-Analysis
```

Agent Tags also use native Zotero tags so they remain filterable and manually
removable. The visible column hides the namespace and shows at most four
canonical English labels:

```text
AI4S:Semantic:Macrophage
AI4S:Semantic:Single-cell transcriptomics
```

The add-on never generates or writes these tags and never reads the local
semantic vocabulary JSON. Re-analysis and source automatic-tag cleanup are
restricted to the audited MCP workflow.

Priority uses the same native-tag approach:

```text
AI4S:Priority:1  # background/supporting
AI4S:Priority:2  # important
AI4S:Priority:3  # core/must-read
```

Priority means personal reading and use priority, not evidence quality. Keep
exactly one Priority tag per item. If conflicting values exist, the column
shows `⚠` and asks the user to choose a star instead of silently choosing one.
The agent may initialize a missing value from a reviewed report-stage
recommendation, but later imports preserve an existing user value.

Hovering over a star previews the prospective rating; clicking commits it in
one Zotero transaction. Clicking the saved level again clears Priority. The
control supports arrow-key preview, Enter/Space to commit, Escape to cancel the
preview, and Delete/Backspace to clear. This is the add-on's only item-write
path: it atomically replaces only `AI4S:Priority:1|2|3` and preserves every
other tag and field. Star presses stop Zotero's row-selection mouse event, so
the first click changes the rating; clicking elsewhere in the cell still
selects the item normally.

For batch rating, select one or more regular items in Zotero's main item tree
and press `1`, `2`, or `3`; press `0` to clear Priority. Bare-number shortcuts
are active only while focus is inside the item tree. They are ignored in search
boxes, editors, the PDF reader, during key repeat, or when a modifier key is
held. The item context menu provides the same commands under **Set Priority**.
After each batch, a progress popup reports updated, unchanged, read-only
skipped, and failed counts.

## Evidence trail (read-only)

The item pane’s **Evidence** section (Chinese UI: **证据**) lists evidence cards
for the selected item. Each card shows the quote, the page and whether that page
is exact, approximate, or absent, full text or abstract only, and the review
project it belongs to. Close reading adds “source located” or “still needs
evidence” when `reading.json` exists.

Cards are read from the workbench data directory (`reviews/<library>/<slug>/evidence.jsonl`),
the same directory the jobs channel uses. Soft-deleted cards are hidden. If that
directory is missing or has no card for the item, the section can show the
AI4S evidence child note instead and marks it as coming from the note. Choose
**Refresh** to read the files again; the section also reloads when you select
another item or when those files change. It never writes the data directory or
the Zotero item.

Click a full-text card to open its PDF attachment in Zotero Reader. An exact
page jumps to that physical page. An approximate page, or a card with no page,
opens the PDF without jumping. Abstract-only cards do not open a page; the
tooltip says so.

Zotero 7 and later provide the item-pane section API. If a build does not, the
section stays hidden and the columns keep working.

## Workbench job channel (ping, native-merge, and metrics-backfill requests)

The add-on polls `<dataDir>/plugin-jobs/` every two seconds for workbench jobs,
asks for confirmation in Zotero, and writes a matching acknowledgement. Three
job types exist: `ping` is only a connectivity test and never changes items;
`native-merge` executes an approved dedupe plan through Zotero's own
`Zotero.Items.merge` after an explicit confirmation dialog (see below); and
`metrics-backfill` is a plugin-authored preview or confirmed-apply request
(see the menu section) that the ping loop never claims, confirms, or rejects —
the running workbench runtime answers it with a `<job_id>.result.json`. This channel is only for
workbench jobs and does not replace the Zotero 10 local write API. It opens no
HTTP endpoint and stores no Zotero, EasyScholar, or other API keys.

Each startup piece is isolated in its own try/catch: metrics columns start
first and independently; then the jobs channel; native-merge loads inside the
channel setup in a separate try/catch so a missing executor cannot take down
ping or preview requests; and the backfill menu starts last, including its
`loadSubScript`, so a menu failure cannot take down columns or the channel.
If the channel setup fails, the columns stay up and the error is logged under
`Workbench jobs channel:` (message and stack) in Zotero's Error Console and
debug output. Native-merge and menu failures use the `Workbench native-merge:`
and `Workbench metrics backfill menu:` prefixes. `bootstrap.js` never calls
`Components.utils.importGlobalProperties`; it uses the bootstrap scope's
existing `IOUtils`/`PathUtils` globals with guarded ES module imports as a
fallback, and falls back from `Timer.sys.mjs` to the main window's interval
timer or a re-arming `setTimeout` loop. A missing path in the symlink check is
treated as "not a symlink" rather than an error.

The directory follows the existing runtime dataDir: on macOS the default is
`~/Library/Application Support/literature-zotero-mcp/plugin-jobs/`; on Windows
it is `%APPDATA%/literature-zotero-mcp/plugin-jobs/`, and on Linux
`${XDG_DATA_HOME:-~/.local/share}/literature-zotero-mcp/plugin-jobs/`.
Custom installations must launch Zotero and the runtime with the same
`LITERATURE_ZOTERO_MCP_DATA_DIR` (or legacy `ZOTEUS_DATA_DIR`) override
(`LITERATURE_ZOTERO_MCP_DATA_DIR` takes precedence, matching the runtime
`defaultDataDir`). Tests inject a temporary dataDir.

Each `<job_id>.job.json` contains `schema_version: 1`, a UUID-v4 `job_id`,
`job_type` (`"ping"`, `"native-merge"`, or `"metrics-backfill"`), ISO `created_at`, a pinned
`payload`, and `plan_hash`. The hash is lowercase SHA-256 of
`JSON.stringify([schema_version, job_id, job_type, created_at, payload])` in
that order; it checks integrity, not authentication. Extra fields and any other
payload are rejected. A ping payload must be empty. A native-merge payload is
exactly `{ plan_path, plan_hash, collection_key }`: the saved dedupe plan file,
its `sha256:` plan hash, and the batch collection key.
`<job_id>.ack.json` contains `job_id`, matching `plan_hash`, `status`
(`accepted`, `rejected`, `completed`, or `failed`), `finished_at`, `error` for
rejection/failure, and — for native-merge — a `clusters` array with one result
per cluster: `cluster_id`, `status` (`success`/`failed`/`skipped`), the final
`master_key`, the `merged_keys`, `added_to_collection`, and `error` on
failure. The ping implementation writes only `completed` or `rejected`.
Terminal receipts are never replayed or overwritten.

The internal runtime helper `createPluginChannel(dataDir)` in
`runtime/src/features/plugin-channel/index.ts` exposes `createPingJob()`,
`createNativeMergeJob(payload)`, `findNativeMergeJob(payload)`,
`listUnfinishedJobs()`, `readAck(job)`, and `waitForAck(job, timeoutMs)`; the
MCP side calls these from `zotero_apply_dedupe_plan` `mode: "apply"`. The plugin
creates an owner-private jobs directory and refreshes `presence.json` on every
scan. That heartbeat is also the silent status probe: it may carry the add-on's
clean manifest version (`addon_version`, same semver rule as ping receipts,
omitted when the manifest version is dirty or missing), and the runtime's
`readAddonPresence(dataDir)` reads it without creating a job, without waiting,
and without any dialog in Zotero — `setup_status` reports the add-on as loaded
and running from a fresh heartbeat alone, and falls back to its config-file
readout when the heartbeat is missing or stale. Before showing the confirmation dialog it writes a
`<job_id>.claim.json` marker and removes it together with the acknowledgement:
the modal dialog blocks Zotero's event loop, so the heartbeat pauses, and a
claimed job keeps `waitForAck` waiting instead of failing on a stale heartbeat.
A missing directory, or an absent/stale heartbeat with no outstanding claim,
still gives an immediate desktop-unavailable error. `waitForAck` defaults to 30
seconds (maximum 120 seconds), then reports a pending confirmation timeout
without removing the job; a native-merge apply reuses the still-pending job on
retry instead of stacking a second one. Shutdown cancels polling, withdraws
claims, and removes presence. No library content belongs in these files; the
ping payload must stay empty.

### Native merge (order 09)

`native-merge` connects the MCP `zotero_apply_dedupe_plan` tool to Zotero's own
merge. The runtime side refuses to create a job unless the user passed the
approved `expected_plan_hash` and the plan's batch collection is exactly the
smoke-test collection `AI4S-smoke-sync-20261126` (`334VW86H`). The plugin side
enforces the same guard again — `src/native-merge.js` refuses any plan whose
batch collection is not `334VW86H`, verifies the plan file's canonical
`sha256:` hash, and checks the job's approved hash before showing anything.

The confirmation dialog lists every cluster: the master item (key and title),
the keys to merge in, and whether the master will be added to the test
collection first. Canceling makes zero Zotero writes. On agree, each cluster
runs `Zotero.Items.merge(master, others)` natively — attachments, notes, tags,
collections, and relations are preserved by Zotero, merged-away items move to
the trash (recoverable), and `dc:replaces` is recorded. The plugin never trashes
or deletes items itself and never calls permanent-delete APIs. After each
successful cluster an `accepted` receipt with the progress so far is written, so
an interrupted job resumes without re-merging finished clusters. A plan file is
only ever read from directly inside `<dataDir>/dedupe-plans/`, with symlink and
size (1 MiB) checks; channel files are capped at 32 KiB.

## Find Available PDF menu

Select up to 50 regular items, then right-click and choose **Find Available
PDF (Workbench)**. Confirm to let Zotero look for and attach PDFs using its
configured resolvers, proxy, and subscriptions. The menu uses each selected
item’s library and key, and reports attached, unavailable, skipped, and failed
items. For anything still missing, try the workbench’s legal OA routes.

## Metrics backfill menu (preview, then confirm write)

Right-click entries in the item list and collection pane — **Backfill Metrics
for Selected Items** and **Backfill Metrics for Current Collection** — queue a
preview request through the job channel. After an explicit confirmation dialog
in Zotero, the add-on writes a `metrics-backfill` job whose payload is exactly
the selected item keys (deduplicated, ≤100) or the collection key; it never
includes items' `Extra` text, local API versions, or any key or secret.

The running workbench runtime notices the job, rebuilds the same plan as
`zotero_backfill_metrics` in **`dry_run`**, and answers with a
`<job_id>.result.json` (counts, `plan_hash`, readable error; never a secret).
The add-on polls for that result and shows the preview in a Zotero progress
popup (`N would update · M skipped · plan_hash …`). A second confirmation
dialog then offers to write that exact plan (update/skip counts and the
`plan_hash` prefix). Cancel writes nothing. Confirm queues a follow-up
`metrics-backfill` job with `mode: "apply"` and `confirm_plan_hash` equal to
the preview's `plan_hash`. The runtime applies it through the same reviewed
`backfillMetrics` path (hash gate, receipt, idempotence), writes a receipt
under `<dataDir>/receipts/metrics-backfill-<job_id>.json`, and returns the
receipt path to the add-on. If the library changed after the preview, the
fresh plan hash will not match and the write is refused — preview again.
The ping loop never claims, confirms, or rejects these request jobs.

The MCP tool `zotero_backfill_metrics` is unchanged: it still defaults to
`dry_run`, and an agent-side apply still requires `confirm_plan_hash` plus an
explicit `receipt_path`. The EasyScholar key stays on the workbench setup
page — the add-on never reads, stores, or transmits it. Test the menu on a
disposable collection first; a declined dialog leaves no job file behind.

## Build and test

Node.js 22.13+ is required for local validation. The build uses one locked,
pure-JavaScript ZIP dependency; the installed XPI has no runtime npm
dependencies and invokes no operating-system archive command.

```bash
npm ci
npm test
npm run check
npm run package
```

The same commands run unchanged in Windows PowerShell. Packaging is implemented
entirely in Node and does not require `zip`, WSL, Git Bash, or 7-Zip.

Colors are a redundant visual cue only: every value remains visible as text,
IF/5-Year IF retain continuous numeric sort keys, and JCR/CAS retain explicit
ordinal sort keys. Descending JCR/CAS sorting places Q1/1区 before Q4/4区.

`npm run package` creates `dist/literature-metrics-<version>.xpi`. The add-on
declares Zotero 7.0 through 10.9 compatibility.

## Install in Zotero

1. Build the XPI package.
2. In Zotero, open **Tools → Add-ons**.
3. Click the gear menu and choose **Install Add-on From File…**.
4. Select the generated `.xpi`, then restart Zotero if prompted.
5. In the main item list, use the column picker to show `IF(2025)`,
   `5-Year IF(2025)`, `JCR(2025)`, `CAS(2025)`, `Journal Metrics`,
   `Article Type`, `Agent Tags`, `AI Summary`, `Priority`, `Citations`, or other verified years. Use Zotero's native
   tag selector to filter by a specific `AI4S:ArticleType:*` value.

This add-on is distinct from the repository-local Codex plugin. Install the
Codex plugin for the skills and MCP; install this XPI in Zotero Desktop for
metric columns.

## Safety

- Do not use this add-on as evidence that an IF/JCR/CAS value is current or
  correctly matched. The audited research workflow remains the evidence source.
- Corrupt or duplicate `AI4S-Metrics` blocks render as empty cells; they do not
  trigger writes.
- Corrupt or duplicate `AI4S-Summary` blocks also render empty; stale blocks
  remain visible with a warning and require an explicit Agent refresh request.
- No API keys, journal-metrics CSV files, PDFs, private notes, or Zotero
  database files belong in this directory.
