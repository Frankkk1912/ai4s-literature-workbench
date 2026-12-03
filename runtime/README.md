# Literature Zotero MCP

`literature-zotero-mcp` is an independently maintained Zotero MCP server for
auditable literature and evidence workflows. It is derived from the
MIT-licensed [Zoteus](https://github.com/oscardvs/zoteus) project and adds
read-only duplicate candidate detection for import batches.

It also provides an Agent semantic-tag workflow with a persistent,
library-scoped English vocabulary, constrained Zotero tag writes, automatic
source-tag cleanup, and hashed plans/receipts.

The explicitly triggered AI Summary workflow reads only each item's title and
abstract, defaults to one Chinese sentence, and persists a versioned
`AI4S-Summary` block in `Extra` without modifying the original Abstract.

This derivative is not affiliated with or endorsed by Zoteus, Zotero, or the
Corporation for Digital Scholarship.

## V1 duplicate workflow

The `zotero_find_duplicates` tool:

- accepts exactly one batch selector: `collection_key` or `tag`;
- requires an explicit `limit` for the selected batch and refuses silent truncation;
- compares the selected batch with all top-level bibliographic items in the
  same Zotero library (the batch `limit` does not cap the library comparison
  scan, which is paginated under its own safety cap);
- detects exact DOI, PMID, and ISBN matches;
- reviews normalized title, creator, year, and item-type evidence;
- recommends a master record using a deterministic metadata-completeness score;
- saves a JSON audit report under the MCP data directory; and
- never merges, trashes, deletes, or modifies Zotero records.

Confirm candidates and complete merges in Zotero Desktop. Zotero's native merge
preserves collection, tag, and citation relationships that cannot be reproduced
through the public Local or Web APIs.

## V1 dedupe merge-plan workflow

`zotero_apply_dedupe_plan` turns a saved `zotero_find_duplicates` report (or a
batch collection key, scanned first) into a reviewable, hashed merge plan.

- Dry-run re-checks read-only that every key still exists, reports current
  versions and batch membership, and never writes Zotero or any file.
- Each cluster names the retained master, the keys to merge in, and what the
  native merge keeps: child attachments and notes (re-parented to the master),
  the tag and collection unions, and relations including the `dc:replaces`
  entries the native merge records for each merged-away item.
- Merged-away items only ever move to the Zotero trash and can be restored
  from there; permanent deletion is forbidden.
- Clusters whose recommended master is outside the batch get an
  add-master-to-collection step first, so the batch does not lose the work when
  in-scope copies are merged away.
- Apply requires the user-approved `expected_plan_hash`, saves and validates the
  plan file, then sends a `native-merge` job through the desktop plugin jobs
  channel. Zotero shows a confirmation dialog listing every cluster (master,
  merge-ins, add-to-collection step); only after the user agrees does the plugin
  run `Zotero.Items.merge` natively, moving merged-away items to the trash
  (recoverable; never a permanent delete). Apply returns `complete`,
  `rejected` (the user declined in Zotero), or `failed` (per-cluster errors in
  the receipt). Execution is restricted to the smoke-test collection
  `AI4S-smoke-sync-20261126` (`334VW86H`); apply refuses any other batch
  collection, and the plugin enforces the same guard again. If the desktop
  plugin is not running, apply fails clearly; a timed-out apply leaves the job
  pending and a retry reuses it. Never fall back to trashing items by hand.
  `zotero_trash_items` and `zotero_delete_items` are not part of the workbench
  profile.

## Evidence import-plan workflow

`zotero_apply_import_plan` consumes the file-based plan produced by
`literature-manager plan-import`.

- Dry-run validates the contract/hash, collection state, live create checks,
  existing-item versions, and every proposed new item without writing.
- Apply requires the exact approved plan hash and a Web API key.
- The tool creates or uniquely reuses the project collection, creates new
  records, updates collection/tag membership for uniquely reused records, and
  persists `zotero_import_receipt.json` after each batch.
- Repeating a completed plan is a no-op; a partial receipt resumes pending work.
- New live matches become `check`; the tool never silently chooses a duplicate.
- It never merges, trashes, deletes, or writes through Zotero Local API.

## Journal-metrics plan workflow

`literature-manager plan-metrics-backfill` creates a hashed plan from a
versioned, reviewed journal-metrics CSV and a Zotero item snapshot. The plan
matches only a unique normalized ISSN; missing or ambiguous matches are recorded
as `skip` and are never guessed from journal names.

`zotero_apply_metrics_plan` first dry-runs the exact plan against live item
versions. After explicit hash confirmation, apply replaces only the managed
`AI4S-Metrics:` line in `Extra`, retains all other Extra text and tags, and
updates only the current `JCR:*` / `CAS:*` tags. Those tags are derived from
the highest metric year, so backfilling an older year cannot downgrade them.
Each apply writes a receipt; no Local API write is permitted.

### EasyScholar backfill

After enriching `ranked_all.json` with EasyScholar, create a conservative
metrics plan for existing Zotero items:

```bash
uv run literature-manager/scripts/zotero_literature_manager.py plan-easyscholar-metrics-backfill \
  --ranked-json output/ranked_all.json \
  --zotero-items output/zotero_items.json \
  --metrics-year 2026 \
  --source-label easyscholar-2026 \
  --library-type user --library-id 1234567 \
  --output output/zotero_metrics_plan.json
```

Review the hash and run `zotero_apply_metrics_plan` in `dry_run` mode before
explicitly approving the exact plan for `apply`. DOI/PMID matches are preferred;
ambiguous or unmatched records remain `skip`.

## Agent semantic-tag workflow

`zotero_semantic_tag_context` returns title/abstract evidence, current item
versions, existing semantic/automatic tags, the vocabulary revision, and a
compact reusable vocabulary subset. The Agent proposes zero to four canonical
English labels per item, reusing aliases whenever accurate; metadata-only items
are limited to two labels and may not receive a mechanism tag.

`zotero_apply_semantic_tags` is an explicitly enabled automatic workflow. It:

- replaces only `AI4S:Semantic:*` on processed bibliographic items;
- removes Zotero automatic tags (`type: 1`) from those same items by default;
- preserves all manual, Article Type, Priority, JCR, and CAS tags;
- checks item versions and the vocabulary revision before writing;
- persists the vocabulary with a lock and atomic rename; and
- saves a hashed internal plan and per-item before/after receipt.

`zotero_cleanup_auto_tags` provides a separate explicit, bounded
collection/library cleanup. `zotero_semantic_tag_vocabulary` inspects and
exports the JSON vocabulary or merge-imports a compatible snapshot using an
expected revision. Runtime vocabulary and receipts are user data and must not
be committed.

`zotero_tag_manager` is the library-wide tag hygiene tool. `scan` clusters
case, punctuation, singular/plural, and vocabulary-alias duplicates with usage
counts, and can add token-overlap suggestions for the agent to judge. `unused`
lists zero-item tags and unused vocabulary entries. `plan` writes a hashed plan
without changing Zotero. `apply` with `dry_run` rechecks item versions and the
vocabulary revision; `apply` requires `confirm_plan_hash`, retags only the
named tags, folds a merged vocabulary loser into the winner's aliases, and
writes a receipt. Untargeted user tags stay. `AI4S:Priority:1-3`,
`AI4S:ArticleType:*`, `JCR:*`, and `CAS:*` change only when the plan names them
and `allow_protected` is set. Item add/remove, tier audits, automatic-tag
cleanup, and vocabulary import/export stay on their existing tools.

## Explicit AI Summary workflow

AI Summary never runs as part of import, project sync, metrics, Agent Tags, or
report updates. After a direct user request, call `zotero_ai_summary_context`
for item keys or one collection. It returns title/abstract evidence, item
versions, stable input hashes, and current/missing/stale state; the default
language is `zh-CN` and records without abstracts are skipped.

The Agent writes one sentence per returned candidate using no external
knowledge, then calls `zotero_apply_ai_summaries` with
`trigger: "explicit-user-request"`. The apply tool validates the live version,
input hashes, sentence length/shape, and the existing managed block; it PATCHes
only `Extra` and saves an internal hashed plan and receipt. `missing` mode never
overwrites a current or stale Summary. `refresh` is accepted only for a user-
requested regeneration. The Zotero Desktop add-on displays valid values in its
read-only `AI Summary` column and marks changed title/abstract inputs stale.

## Development

Requirements: Node.js 22.13 or newer.

```bash
npm install
npm test
npm run typecheck
npm run build
```

The package is intentionally marked `private`. The staged source has been
verified against the upstream Zoteus `v1.0.2` tag, but public distribution still
requires an explicit release and security review. Exact provenance is recorded
in `THIRD_PARTY_NOTICES.md`.

## Runtime configuration

The server supports the upstream Zoteus configuration variables for backward
compatibility, including `ZOTERO_API_KEY`, `ZOTEUS_LOCAL`, and the other
`ZOTEUS_*` settings documented in `.env.example`.

For the literature workbench, set:

```text
LITERATURE_ZOTERO_MCP_TOOL_PROFILE=workbench
```

This exposes only `zotero_whoami`, `zotero_search_items`, `zotero_get_item`,
`zotero_list_collections`, `zotero_get_fulltext`, `zotero_fulltext_context`,
`zotero_find_available_pdf`, `zotero_apply_fulltext_handoff`,
`zotero_apply_import_plan`,
`zotero_apply_metrics_plan`, `zotero_backfill_metrics`, `zotero_apply_citation_plan`, `zotero_find_duplicates`,
`zotero_apply_dedupe_plan`, `zotero_semantic_tag_context`, `zotero_apply_semantic_tags`,
`zotero_cleanup_auto_tags`, `zotero_semantic_tag_vocabulary`,
`zotero_tag_manager`, `zotero_sync_literature_project`,
`zotero_ai_summary_context`, and `zotero_apply_ai_summaries`. Schema validation, collection creation, batch item
creation, and tag/membership updates remain internal to the import-plan tool.
`zotero_list_collections` is read-only and is how an agent finds a collection
key before scoping a search. Use `full` only when developing or explicitly
using inherited low-level tools. Combining `workbench` with
`ZOTEUS_READ_ONLY=true` removes write-capable tools and leaves twelve tools:
the three setup tools (`setup_status`, `open_setup`, and `install_search_helper`)
plus the read-only workflow tools, including collection listing, fulltext,
semantic-tag, and AI Summary context preparation. The helper download never
touches the library.

For an explicitly requested fulltext workflow, first try
`zotero_find_available_pdf`, which runs Zotero Desktop's own Find Available
PDF (the user's resolvers, proxy, and subscriptions) on selected item keys
through the jobs channel and skips cleanly when Zotero is closed. Then use
`zotero_fulltext_context` to preflight exact parents and local file PDFs. Send
only eligible records to the independent OA Fulltext MCP, then pass its returned
`handoff_id` and `handoff_hash` to `zotero_apply_fulltext_handoff`. The apply
tool reads only the owner-private exchange root, revalidates every artifact hash
and live parent DOI, skips an existing file PDF, and resumes interrupted uploads
with the same attachment key. It accepts no caller-provided file path or URL.

For a first-time local setup, run the interactive command from the runtime
directory after building it:

```bash
npm run zotero:configure -- setup
```

It reads the key through a masked terminal prompt, verifies it against Zotero,
and stores it outside the repository and plugin bundle. Do not paste the key
into an agent chat, a command argument, `.mcp.json`, or a tracked `.env` file.

At startup the server reads a per-user private file if it exists:

- macOS: `~/Library/Application Support/ai4s-literature-workbench/zotero.env`
- Windows: `%LOCALAPPDATA%\\ai4s-literature-workbench\\zotero.env`
- Linux/WSL: `${XDG_CONFIG_HOME:-~/.config}/ai4s-literature-workbench/zotero.env`

### TLS trust

Certificate verification is on by default and is never disabled silently. To
trust a school or company gateway that re-signs traffic, export its root
certificate as a PEM file and point one of these at it:

- `SSL_CERT_FILE` / `REQUESTS_CA_BUNDLE` — the first one set is loaded on top
  of the built-in roots, both by the Python search scripts and by this
  server's outbound requests (through its undici dispatcher).
- `NODE_EXTRA_CA_CERTS` — the same for Node itself; honored at startup and
  validated loudly when it points at an unreadable file.
- The Python scripts verify against the system certificate store when the
  optional `truststore` package is importable (`uv add truststore`); without
  it they still work on the standard certificates. Node 22.15+ can use the
  system store by starting with `NODE_USE_SYSTEM_CA=1`.

An invalid CA path is a clear startup error, never a silent skip.
`LITERATURE_TLS_INSECURE=1|true|yes` disables verification for the process,
warns loudly in the logs and in `setup_status`, and exists only as an explicit
last resort on a trusted private network.

Set `LITERATURE_ZOTERO_MCP_ENV_FILE` to point at a different private env file
if required. Existing process environment variables still win over file values.
The legacy `~/.config/ai4s-literature-workbench/zotero.env` path remains
readable during migration; the setup command copies its settings to the native
location when it creates or updates a key.

PubMed and EasyScholar keys use `academic-research.json` in that same
directory. `PUBMED_API_KEY` and `EASYSCHOLAR_SECRET_KEY` override the file.
An older `frank-ai4s/academic-research.json` (under `~/.config`, or
`%LOCALAPPDATA%` on Windows) is still read when the workbench file is absent.

The preferred data-directory override for this derivative is:

```text
LITERATURE_ZOTERO_MCP_DATA_DIR=/path/to/runtime-data
```

`ZOTEUS_DATA_DIR` remains accepted as a migration alias. The default directory
name is `literature-zotero-mcp` on macOS, Linux, and Windows. The MCP
initialize handshake name is `ai4s-literature-zotero`; this directory name
is unchanged.

Web API credentials are required for writes and group libraries. The Zotero
desktop Local API is read-only. Never commit API keys, runtime reports, Zotero
databases, private attachments, or unpublished annotations.

## License and attribution

The project is distributed under the MIT License. Zoteus attribution and the
unaltered upstream license are preserved in `THIRD_PARTY_NOTICES.md` and
`licenses/ZOTEUS-LICENSE`.
