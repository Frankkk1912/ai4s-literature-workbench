# Changelog

All notable changes to Zoteus are documented here. The format is based on
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and this project adheres to
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

### Changed

### Fixed

## [0.11.0] - 2026-12-10

### Changed

- Version aligned with the ai4s-literature-workbench 0.11.0 release (item-pane Evidence section, readable PDF attachment names, dual plugin-root launcher, documentation site, and pre-1.0 fixes). See the root CHANGELOG.

## [0.10.0] - 2026-12-07

### Changed

- Version aligned with the ai4s-literature-workbench 0.10.0 release (plugin fixes, marketplace bundles, OpenAlex setup, pause checkpoints). See the root CHANGELOG.

## [0.9.1] - 2026-12-05

### Changed

- Version aligned with the ai4s-literature-workbench 0.9.1 patch release (full-text fixes only). See the root CHANGELOG.

## [0.9.0] - 2026-12-05

### Changed

- Version aligned with the ai4s-literature-workbench 0.9.0 release (no 0.8.0 release). See the root CHANGELOG for workbench changes.

## [0.7.0] - 2026-12-04

### Added

- PDF close reading captures Zotero PDF annotations, verifies quotes against attachment text or the abstract, and previews and writes a managed Zotero child note with conflict detection.
- Added the Cursor plugin manifest, marketplace logo assets, and a root `mcp.json`.

## [0.6.0] - 2026-12-04

### Added

- Fulltext tries a user-configured OpenURL or EZproxy template after legal open-access routes are exhausted. `fulltext_session_open` opens the gateway in the visible system browser, where sign-in cookies stay separate from the HTTP client.
- The literature-metrics add-on adds **Find Available PDF (Workbench)** to Zotero's item context menu, using Zotero's configured PDF resolvers.

### Changed

- Fulltext enforces destination checks and rate limits on every HTTP redirect hop, keeps expanded institutional URLs in memory, and returns fixed failure messages.

### Fixed

- Windows browser launch uses a fixed PowerShell command that bypasses `cmd /c start`.

## [0.5.0] - 2026-12-03

### Added

- Traceable review foundation (v0.5 M0 + M1): Zod contracts under `features/review/`, synthetic PDF fixtures, CJK tokenization, quote normalization and location, pdfjs CMap and standard-font extraction with page labels, and a `content_sha256` page-text cache. Bundles now include `cmaps/` and `standard_fonts/`.
- Traceable review corpus and evidence cards (v0.5 M2 + M3): `review_project_init`, `review_corpus_build`, `review_passages`, `review_evidence_add`, and `review_evidence_list` write under `<dataDir>/reviews/<libType>-<libId>/<slug>/`, with verbatim evidence cards, BM25 passages, and local/cloud PDF text sources.
- Traceable review draft audit and export (v0.5 M4 + M5): `review_verify_draft` and `review_export` (Markdown / Word `.docx` with Zotero live fields, offline citeproc, bundled official Vancouver / vancouver-superscript / GB/T 7714 / APA 7).
- `review_outline_check`, Pandoc / RTF Scan / ODF Scannable Cite export formats, bibliography audit, annotation-backed `review_passages`, and `zotero_apply_review_notes` (dry-run by default). Workbench profile exposes 35 tools (21 read-only).

### Changed

### Fixed

- Review export defaults to the official Zotero `vancouver` CSL with no formatting overrides. `review_project_init` / `review_export` accept any CSL style ID or Zotero style URL; non-bundled IDs are fetched and cached under `<dataDir>/csl-styles/`. Numeric styles no longer append a visible `:page` suffix; PMID is included in Word `itemData`.

## [0.4.0] - 2026-12-03

### Added
- `setup_status` confirms the Zotero Desktop add-on is loaded by silently reading the heartbeat (`presence.json`) the add-on refreshes on every scan, and reports its clean manifest version when present. A missing or stale heartbeat falls back to the previous config-file readout. No confirmation dialog appears on this path. Ping receipts may still carry a semver-validated `addon_version` (ping jobs only); the `ping` job stays the explicit connectivity test.
- `zotero_lookup_identifiers`: a read-only batch (up to 50) exact DOI/PMID presence check against the default library (bare, `doi:`-prefixed, or doi.org URLs; PMIDs bare or `pmid:`-prefixed). Reports the matching item key, title, and itemType, or not found. Use it instead of repeated keyword `zotero_search_items` queries.
- `zotero_find_available_pdf`: runs Zotero Desktop's own Find Available PDF on
  selected parent item keys through the plugin jobs channel. The add-on's new
  `find-pdf` job type carries only up to 50 exact item keys (hash-pinned, like
  ping and native-merge), shows one confirmation dialog, writes crash-safe
  per-item receipts, and never re-attaches an item already reported found. A
  missing desktop add-on or closed Zotero is a clean `skipped` result, not an
  error, so the caller continues with the legal-OA Fulltext MCP. A retry after
  an ack timeout reuses the still-pending job instead of stacking a second one.

### Changed
- The MCP initialize handshake name is `ai4s-literature-zotero` (`SERVER_NAME`, PR #55), matching `setup_status` and `zotero_whoami`. It previously announced `literature-zotero-mcp`. Rename a hand-written host entry that still uses the old name for this server; the on-disk data directory stays `literature-zotero-mcp`. The npm package name is unchanged. Version is 0.4.0.
- `setup_status` confirms the Zotero Desktop add-on from that silent
  `presence.json` heartbeat rather than a ping job. A fresh heartbeat
  reports the add-on as loaded and running, with its clean manifest version
  when present; a missing or stale heartbeat falls back to the config-file
  readout. No confirmation dialog appears in Zotero on the `setup_status`
  path, and there is no 5-second ping wait. The `ping` job type stays the
  explicit, confirmatory connectivity test.

### Fixed
- v0.3.1 fixes that landed on main after 0.3.0 ship in this release (PR #48). Import-plan hashes agree with the Python helper for mixed-case tags, and the Europe PMC `setup_status` probe has a 15 s budget (other probes stay at 6 s).

## [1.0.2] — 2026-06-01

### Fixed
- `zotero_bibliography` and `zotero_export` now mirror their rendered output into
  `structuredContent`, not only `content`. MCP clients that read the structured channel
  (e.g. the claude.ai connector) were surfacing just a summary (`{style, itemCount}` /
  `{format, length}`) and dropping the actual bibliography/export text.
  `zotero_format_bibliography` also returns the joined `bibliography` string alongside
  `entries` for consistency.
- Zotero fetcher: a slow single request that exceeds the time budget is no longer reported
  as rate-limiting. The 408 now distinguishes genuine throttling (a 429/503/`Backoff` was
  observed → back off and retry sequentially) from an expensive query that was simply slow
  (e.g. a full-text `qmode=everything` scan over a large library → narrow the query or lower
  the limit), so the guidance matches the real cause.
- OAuth (`MODE=zotero`): removed `identity=1` from the Zotero authorize URL, which forced
  identity-only mode and prevented a real API key from being issued.

## [1.0.1] — 2026-06-01

### Changed
- `zotero_search_items`: a quick search (`q`) with no pinned `qmode` that returns nothing now
  auto-retries once in `everything` mode (notes + attachment full text) before reporting
  absence, so "is X in my library?" checks no longer false-negative on terms that appear only
  inside PDF text. Empty `everything` results are reported as strong-but-not-conclusive
  (un-indexed/scanned/un-synced PDFs aren't full-text searchable). The response gains `qmode`
  (effective) and `broadened`; only previously-empty searches change behavior.
- `zotero_fulltext`: description now states it is not a search and points to
  `zotero_search_items` (qmode=everything) for finding which items contain a term.
- Zotero fetcher: bounded per-request time budget (~25s, overridable) with an `AbortController`,
  so a rate-limited (429/503) retry loop or a stalled connection fails fast with an actionable
  408 ("retry sequentially, avoid parallel batches, keep responses concise") instead of hanging
  until the MCP connector's own per-call timeout fires. The budget is per request (not per
  operation), so multi-request batch flows are unaffected. 429/503 messages and the server
  `instructions` now also steer the model toward sequential calls.

## [1.0.0] — 2026-05-31

First public release: published to npm as a scoped public package, listed in the MCP
registry, and shipped as a Claude Desktop DXT.

### Added
- Published `@oscardvs/zoteus` to npm (`npx -y @oscardvs/zoteus`), scoped public with `publishConfig.access=public`.
- MCP registry listing via `server.json` (npm package + hosted remote endpoint).
- Refreshed Claude Desktop DXT one-click package (local-API toggle, icon, self-contained bundle).
- **CIMD (Client ID Metadata Document)** support: resolve a URL `client_id` to a registered
  client without DCR, advertised via `client_id_metadata_document_supported`. Prerequisite for
  the claude.ai connector directory (single shared app instead of per-connection DCR).
- `CHANGELOG.md` and a maintainer distribution runbook (`docs/distribution.md`).
- README launch polish: npm badge, connect matrix, directory/CIMD note.

## [0.12.0] — 2026-05-30 (M13)
### Added
- Production hardening: `/healthz` `/readyz` `/metrics`, secret-redacting logger (text/JSON),
  `/mcp` rate limiting, graceful shutdown (drain → flush store + indexes → close).
- Deploy IaC: docker-compose + Caddy, systemd + Fly alternatives, backups, GHCR release workflow,
  `docs/deployment.md` runbook.

## [0.11.0] — (M12)
### Added
- `zotero_get_fulltext` (passage retrieval with page locators), `zotero_tag_audit`,
  `zotero_list_tags`, `zotero_list_collections`, `zotero_export format:"better-biblatex"`,
  `zotero_update_item dry_run` diff, query-centred search snippets.

## [0.10.0] — (M11)
### Added
- Multi-tenant per-user Zotero login (OAuth `zotero` mode); per-user encrypted token store.

## [0.9.0] — (M10)
### Added
- OAuth 2.1 + PKCE authorization server in front of `/mcp`; passcode-gated consent;
  HTTP transport + DXT + initial MCP registry entry; turn-key claude.ai custom connector.
