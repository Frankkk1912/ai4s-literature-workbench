# Changelog

All notable changes to the XPOLAR repository (formerly AI4S Literature Workbench) are
documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/).
Versioning follows [Semantic Versioning](https://semver.org/lang/zh-CN/).

## [Unreleased]

### Added

### Changed

- Renamed to XPOLAR (eXplainable Platform Of Literature Analysis & Review). The repository is now `Frankkk1912/xpolar`; GitHub redirects the old `ai4s-literature-workbench` URLs, including release downloads and the Zotero add-on update feed. The plugin and marketplace are named `xpolar` (install with `xpolar@xpolar`), the release archive is `xpolar-<version>.zip`, the setup skill is `xpolar-setup`, and the launchers are `Setup XPOLAR.bat` / `Setup XPOLAR.command`. To move an existing install, remove the old `ai4s-literature-workbench` plugin and marketplace and install `xpolar`.
- Unchanged on purpose, so existing setups and libraries keep working: the private config, cache and data folders (still named `ai4s-literature-workbench`), the MCP server names `ai4s-literature-zotero` and `ai4s-literature-fulltext`, `AI4S_*` environment variables, Zotero tags and note markers (`AI4S-Evidence-Card` and the rest), and the Zotero add-on id. The Zotero add-on folder (`literature-metrics/`) still names the old repository in its manifest and update feed until its next release, because its update feed carries the hash of the published 0.11.0 XPI; those URLs redirect.

### Fixed

## [0.11.0] - 2026-12-10

Minor release since v0.10.0. The Zotero add-on (literature-metrics) moves to 0.11.0. The item pane gains a read-only Evidence section: each card shows the quote, page, whether support is full text or abstract only, and the verification status. Clicking a full-text card opens that PDF in Zotero Reader on the exact page; an approximate or missing page opens the PDF without jumping, and an abstract-only card stays in the pane. Attached full-text PDFs use a readable filename. Root `mcp.json` launches for both the Cursor marketplace (`${CURSOR_PLUGIN_ROOT}`) and Agent Plugins hosts (`${PLUGIN_ROOT}`). The documentation site is English-first, with Simplified Chinese on the language switch.

### Added

- English-first documentation site (MkDocs Material, #84), with Simplified Chinese on the language switch. The landing page is written for the site. Install, Features, and Example prompts are generated from the READMEs, and the guides are copied from `docs/`. GitHub Actions builds the site and deploys it to GitHub Pages.
- The Zotero add-on can read one item's evidence cards from the workbench data directory (`reviews/<library>/<slug>/evidence.jsonl`, plus close-reading `reading.json`). Soft-deleted cards are skipped. Zotero evidence child notes are used only when that directory is missing or has no card for the item, and those cards are marked as coming from the note. Nothing is written.
- The Zotero item pane has a read-only Evidence section: quote, page, full text or abstract only, verification status (exact / approximate / no page, and whether close reading has located the source), and the review project. It refreshes when the selected item changes, when those files change, or when you press Refresh. Chinese and English follow the Zotero locale. Zotero builds without item-pane sections keep the rest of the add-on and hide this section.
- Clicking a full-text evidence card opens its PDF attachment in Zotero Reader. An exact page jumps to that physical page (`pageIndex` is the 0-based index). An approximate or missing page opens the PDF without jumping. Abstract-only cards stay in the pane and explain why the jump is disabled.

### Changed

- The documentation site is named XPOLAR (eXplainable Platform Of Literature Analysis & Review), formerly AI4S Literature Workbench, and is published at <https://xpolar.figvela.com/> (#89).
- Full-text PDFs attached in Zotero use a readable filename such as `Smith-2024-CRISPR-delivery-in-liver.pdf` (filesystem-safe, at most 100 characters). When author, year, and title are all missing, the name falls back to the DOI, then the item key, then the artifact hash. The private full-text store stays addressed by SHA-256.
- Root `mcp.json` works for both the Cursor marketplace (`${CURSOR_PLUGIN_ROOT}`) and Agent Plugins hosts such as ChatGPT desktop (`${PLUGIN_ROOT}`). Each host expands only its own token.

### Fixed

- Local dashboard doc: the workbench-core row checks `dist/index.js` and then `bundle/index.mjs` for both runtimes, matching the status probe.
- The Zotero item-pane Evidence section stays blank, and the sidenav shows a clipped “Evic” label, when its Fluent messages have a text value: Zotero copies that value over the section and the sidenav button, which deletes the section body. Those messages are attributes only (`.label` / `.tooltiptext`). The body is HTML inside the XUL item pane, the icon is shipped in the add-on, and a failed read still shows Refresh plus the unavailable state. Zotero 10 no longer imports `Services.sys.mjs`; the bootstrap uses the Services global instead.
- `report.md` selected-papers table includes IF, JCR, and CAS when journal metrics or EasyScholar provide them. Blank cells stay blank.
- `review --scope` / `--project-slug` writes that slug into `priority_recommendations.json`. A sidecar whose scope does not match `zotero_sync_literature_project` still imports the papers at Priority 1 and reports how to regenerate the sidecar, instead of failing the sync.
- Selection ids `pmid:` and `doi:` (and a bare DOI, PMID, or record id) resolve for PubMed records whose stable id is the DOI.
- Fulltext PDF checks keep a DOI together when pdf.js splits it into adjacent runs (`10.3724` `/` `abbs.2026078`) or when those runs were joined with spaces. Title matching accepts the same spacing. A different DOI or title still fails.
- `zotero_fulltext_context` and fulltext attach treat a Zotero-downloaded PDF (`linkMode: imported_url`, `application/pdf`) as a stored file. An HTML snapshot with the same link mode stays a non-PDF attachment.
- Zotero 10 local writes remember Always Allow in a mode-600 file under the workbench config directory and reuse it in later processes. The key is never logged. The permission wait defaults to 5 minutes (`ZOTEUS_LOCAL_AUTHORIZE_TIMEOUT_MS`). A second save waits on an open dialog instead of stacking another one.
- `review_corpus_build` and `close_reading_prepare` find the Zotero data directory from `ZOTERO_DATA_DIR`, the running local API, Zotero prefs, or `~/Zotero` when `zotero_data_dir` is omitted, so local PDFs are read instead of staying abstract-only.
- The add-on update feed offers 0.11.0 with the hash of the XPI the v0.11.0 release publishes. It no longer lists 0.10.0 with a hash of an unreleased rebuild, which failed Zotero's integrity check against the published v0.10.0 file.

## [0.10.0] - 2026-12-07

Minor release after the v0.9.1 real-world plugin fixes and marketplace cold-start work. The Zotero add-on (literature-metrics) moves to 0.10.0 with Find Available PDF so found attachments can report their Zotero storage path. Workbench profile tool counts are now 46 tools, 30 in read-only (was 43 / 28 in 0.9.0 docs).

### Added

- OpenAlex API key can be verified and stored from the local setup page; `setup_status` reports it under Optional / Needs you, and research runs record `sources_attempted` / `sources_succeeded` / `sources_failed` instead of silently degrading to PubMed-only.
- `zotero_apply_artifact_note` previews and applies a project artifact note with a dry-run `plan_hash` gate.
- `review_evidence_update` and soft-delete `review_evidence_remove` with tombstones.
- Literature skills and onboarding docs add four user-confirmation pauses (after the search plan, before Zotero import, before Agent Tags, and before outline vs close-read). Sync still never writes Agent Tags. No new MCP tools for the pauses.

### Changed

- Claude Code: the plugin manifest now loads the Zotero and fulltext tool servers from this release's `.mcpb` files by URL, so installing from the GitHub marketplace needs no clone or build (Node.js 22.13+ on PATH is still required). The release zip keeps launching its own bundled copies, offline. The `.mcpb` bundles now also declare Linux support.
- Marketplace / host installs that copy `main` without a build now start from committed self-contained esbuild bundles under `runtime/bundle/` and `fulltext-runtime/bundle/` (CI rebuilds and fails on drift).
- Project sync always writes default Priority 1 without a sidecar; Literature search records fill from real `search_plan.json` run data; report-note HTML drift warns and skips the note instead of blocking the rest of the sync.
- Documented that project sync does not write Agent Tags; removed the dead `semantic_tag_candidates.json` format from docs (Agent Tags stay on the explicit preview/apply tools).
- README (EN/CN) workbench tool counts now match main: 46 tools, 30 in read-only.

### Fixed

- Semantic tags: `zotero_semantic_tag_context` prefers cloud Web API versions so `zotero_apply_semantic_tags` no longer hits 100% `version-conflict` against the local API counter.
- Fulltext: bioRxiv/medRxiv DOI prefix `10.64898` is recognized; `DOWNLOAD_NOT_PDF` names Content-Type and final URL; receipts record per-candidate `attempts[]`; PDF verify accepts `arXiv:id` in text; linked-file path errors use structured codes.
- Find Available PDF (add-on): found attachments can include Zotero storage path (`path_applied` / `path_skipped_reason`); local API connection refused is distinguished from other probe errors.
- Review / close reading: draft verify joins soft-wrapped lines, recognizes inline PMID/DOI markers, warns when full-text items are cited without evidence cards, reduces `number_mismatch` false positives, ignores HTML comments, softens meta/continuation uncited noise, folds `single_source` infos, auto-fills locators from exact page labels, matches quotes truncated at PDF end-of-line hyphens, and rejects stale close-reading note plans after units change; close-reading re-submit uses replace mode so orphan units are not appended.
- Sync / metrics / tags: no fake `metrics_missing` without enrichment input; metrics Extra compares ignore `retrieved_at` churn; MeSH/semicolon/CJK tag scan judgment; AI summary context reports `version_source` and dry-run can preview without writing; `confirm_plan_hash` with `dry_run` true errors; workbench tool descriptions no longer name hidden tools.
- Export / report polish: volume/issue/pages sync, zh-CN bibliography polish, `semantic_invalidated`, rtf_scan markdown strip, report HTML soft-break for lists and code-before-emphasis; outline move aliases and clearer missing-move errors.
- Research / install: merge-rank warns and records `total_before_truncation` on `--top-n`; `uv run` hint when `workbench_tls` import fails; annotations stay visible when corpus text is missing.

## [0.9.1] - 2026-12-05

Patch release: full-text PDF retrieval was broken out of the box in 0.9.0. The Zotero add-on (literature-metrics) is unchanged and stays at 0.9.0.

### Fixed

- Fulltext: PMC PDFs are fetched again. The PMC website now answers non-browser clients with a "preparing to download" HTML page, so PMC PDFs are now taken from NCBI's public PMC cloud bucket (`pmc-oa-opendata`, newest article version, only when the license includes a PDF), with the website URL kept as a fallback. An HTML page returned for a PDF URL now fails that candidate as `DOWNLOAD_NOT_PDF` with a clear reason.
- Fulltext: PDF verification passed the downloader's Node `Buffer` to pdfjs, which rejects it, so every valid PDF was reported as `PDF_INVALID`. It now passes a plain `Uint8Array` copy.

## [0.9.0] - 2026-12-05

This release also ships the planned 0.8 wrap-up. There was no 0.8.0 release.

### Added

- Root portable Agent Plugins `plugin.json` (version 0.9.0) alongside existing `mcp.json` and `skills/` for ChatGPT/Codex-compatible desktop packaging. Not an official marketplace listing.
- Reviews and introductions now start by displaying verified local close-reading quotes. Browse by item or section with `review_passages` (`source: "close_reading"`) and promote selected units into the review project's evidence cards. Abstract-only support stays labeled 仅有摘要.
- Research question searches now start with a user-reviewable decomposition. `review --decomposition-json` validates concepts and records which terms appear in each PubMed and OpenAlex query in `search_plan.json`, with the decomposition and query coverage displayed in `report.md`.
- Proposal backgrounds (开题报告背景 / 立项依据) and manuscript introductions (论文引言) now have a delivery checklist and opt-in checks in the existing outline and draft validators for required moves, evidence-card coverage, and visible 仅有摘要 labels.

### Changed

- README (EN/CN) workbench tool counts now match main: 43 tools, 28 in read-only (was stale 24/12).
- README project-structure trees list `.cursor-plugin/`, root `plugin.json`, `mcp.json`, `.mcp.json`, and `assets/`.

### Fixed

- Bundled JCR metrics now match print, electronic, and linking ISSNs, with an exact normalized journal title or abbreviation fallback. Review filters use the same match, and ambiguous names are skipped.
- Word review export cleans common LaTeX leftovers in draft prose while preserving evidence-gap sections, 仅有摘要 labels, and live Zotero citations and references. Fixture tests check ZIP and OOXML integrity.

## [0.7.0] - 2026-12-04

### Added

- PDF close reading now prepares versioned page text and captures all Zotero PDF annotation types across an item's attachments. It verifies excerpts, saves a structured local reading, and marks abstract-only readings as 仅有摘要.
- Preview and write one managed Zotero close-reading note per item with verifiable quote locators and conflict detection against the last successful write. On another machine, import the synced note, re-verify its quotes against the current attachment or abstract, and explicitly submit eligible quotes to a review project. Automatic writing-skill display, a close-reading passage source, and a browse-and-promote interface are deferred.
- Cursor plugin manifest (`.cursor-plugin/plugin.json`) and marketplace logo assets (`assets/logo.svg`, `assets/logo.png`), plus a root `mcp.json`.

## [0.6.0] - 2026-12-04

### Added

- Fulltext can try a user-configured OpenURL or EZproxy URL template after exhausting legal open-access sources.
- `fulltext_session_open` opens the configured gateway in the visible system browser. Sign-in cookies stay in the browser, separate from the Fulltext HTTP client.
- Zotero's literature-metrics add-on adds **Find Available PDF (Workbench)** to the item context menu. It uses Zotero's configured PDF resolvers.

### Changed

- Fulltext validates the destination and applies rate limits at every HTTP redirect hop. Expanded institutional URLs stay in memory, and failures use fixed messages.

### Fixed

- Windows browser launch uses a fixed PowerShell command that bypasses `cmd /c start`.

## [0.5.0] - 2026-12-03

### Added

- Traceable review foundation (v0.5 M0 + M1): evidence-card contract and Zod schemas, four redistributable synthetic PDF fixtures with gold-standard quotes, CJK unigram + bigram tokenization, `normalizeForMatch`, pdfjs CMap/standard-font extraction with `getPageLabels()`, a `content_sha256` page-text cache, and `locateQuote`. Bundles now ship `cmaps/` and `standard_fonts/`. Gold quotes hit 15/15 pages on the text fixtures; the scanned fixture returns `no_text`.
- Traceable review corpus and evidence cards (v0.5 M2 + M3): five workbench tools (`review_project_init`, `review_corpus_build`, `review_passages`, `review_evidence_add`, `review_evidence_list`) write under `<dataDir>/reviews/<libType>-<libId>/<slug>/`. Corpus build paginates collections, prefers local Zotero storage and linked (ZotFile) PDFs when a data directory is supplied, then Web PDF bytes, cloud fulltext, and `.zotero-ft-cache`; missing-PDF items with a DOI are returned as suggestions only. Evidence cards are stored in `evidence.jsonl`, verified verbatim after `normalizeForMatch`, rejected with the top 3 BM25 candidates on mismatch, and idempotent on `card_id`. Read-only PDF annotation counts are recorded on corpus entries.
- Traceable review draft audit and export (v0.5 M4 + M5): `review_verify_draft` parses Markdown citation markers (`[@EC-ITEMKEY-0001]`, `[@EC-ITEMKEY-0001, p. 1187]`, `[@A; @B]`, full-width brackets, and `[@item:KEY]` / `[@KEY]` corpus items), then audits them against `project.json`, `corpus.json`, and `evidence.jsonl`. It flags fabricated or unknown keys, stale content hashes, page/locator mismatches, quotes that no longer locate, numeric claim mismatches, uncited claim-like sentences, abstract-only support, and single-source claims, and can write `verification.json` plus a semantic skeleton. `review_export` renders in-text citations and a bibliography offline with citeproc (bundled CSL for official Vancouver, `vancouver-superscript`, GB/T 7714-2015 numeric, and APA 7, plus `zh-CN` and `en-US` locales) and writes Markdown or a Word `.docx` under `exports/`. The `.docx` contains `ADDIN ZOTERO_ITEM CSL_CITATION` and `ADDIN ZOTERO_BIBL` fields with formatted fallback text and Zotero document preferences so the Zotero Word plugin can refresh or restyle the citations.
- `review_outline_check` checks JSON and Markdown outlines for missing evidence, unknown references, abstract-only or single-source support, and uncited corpus items. `review_verify_draft` now accepts hash-checked semantic verdicts and persists them in `verification.json`. `review_passages` can list Zotero PDF highlights with page information as candidates for verbatim evidence checks.
- Review export adds Pandoc Markdown with Better BibTeX or deterministic citekeys, a CSL-JSON bibliography and a citeproc command, plus Zotero RTF Scan and ODF Scannable Cite formats. Each export includes a bibliography audit.
- `zotero_apply_review_notes` previews and applies one project-marked child note per parent item with evidence cards. It requires a confirmed plan hash, saves an apply receipt, and uses Zotero versions for conflict detection. The workbench profile now exposes 35 tools, including 21 in read-only mode.

### Changed

### Fixed

- Review export now defaults to the official Zotero `vancouver` CSL with no formatting overrides: superscript, bracketed or author-date citations are decided by the CSL style. `review_project_init` and `review_export` accept any CSL style ID or Zotero style URL (e.g. `vancouver-superscript`, `apa`, `nature`); bundled styles render offline, other IDs are fetched from zotero.org (fallback CSL repository) and cached under `<dataDir>/csl-styles/`, with a clear error listing bundled IDs when offline. The Word `ZOTERO_PREF` style equals the chosen ID. Numeric styles no longer append a `:page` suffix to visible citations; locators stay in the Zotero fields and the export audit, which also records exact evidence page labels. PMID is included in `itemData`.

## [0.4.0] - 2026-12-03

### Added

- `setup_status` now confirms the Zotero Desktop add-on is actually loaded
  instead of only finding it in the profile. It silently reads the heartbeat
  (`presence.json`) the add-on refreshes on every scan, reports "loaded and
  running" with the add-on's clean manifest version (`addon_version`,
  semver-validated, omitted when dirty or missing), and falls back to the
  previous config-file readout when the heartbeat is missing or stale. No
  confirmation dialog appears in Zotero on the `setup_status` path. The
  `ping` job type stays the explicit connectivity test, and ping receipts
  may still carry the same `addon_version` (ping jobs only).
- EasyScholar journal matching now survives PubMed-style titles: a trailing
  ` : ABBREVIATION` suffix (fullwidth colon included) is stripped before the
  name query, and when a record has an ISSN that the bundled JCR CSV knows,
  the CSV's official journal name is queried first, falling back to the
  cleaned record title. Cache entries written by older runs still hit via a
  legacy-key fallback; new entries are keyed by the cleaned/official name.
  `enrich-easyscholar` gained an optional `--journal-metrics` override
  (defaults to the bundled CSV when present).
- New read-only workbench tool `zotero_lookup_identifiers`: a batch (up to
  50) of DOIs (bare, `doi:`-prefixed, or doi.org URLs) and PMIDs (bare or
  `pmid:`-prefixed) is checked against the default library with exact
  normalized matching, reporting per identifier the saved item (key, title,
  itemType) or not found. Use it for "is this paper already in my library?"
  presence checks instead of repeated keyword `zotero_search_items` queries;
  `plan-import` and project-sync still deduplicate on their own.
- `recommend-priority` proposes which papers to read first: it reads
  `ranked_all.json`, applies a transparent, deterministic heuristic (high
  phrase-level `relevance_score` plus a strong additive `score` → Priority 3
  for a small top slice; the next slice → Priority 2; identity `mismatch`
  never reaches Priority 3; compact caps of 5 and 10), and writes a valid
  `priority_recommendations.json` draft keyed by canonical stable evidence
  IDs. The default `review` command now writes the same draft sidecar
  automatically (off-switch: `--no-priority-recommendations`; an existing
  hand-edited sidecar is preserved), so a fresh run no longer leaves the
  report's Priority column stuck at 1. The draft is meant to be edited, not
  treated as a final judgment.
- Open-access fulltext attach, wired end to end. The Zotero Desktop add-on
  gains a tightly-schema'd `find-pdf` plugin job that runs Zotero's own
  Find Available PDF (`Zotero.Attachments.addAvailableFile`, the user's
  configured resolvers, institutional proxy, and subscriptions) for selected
  item keys, behind one confirmation dialog, with per-item receipts and safe
  resume after an interruption. The new `zotero_find_available_pdf` MCP tool
  submits it through the jobs channel; when Zotero or the add-on is not
  running the tool reports a clean skip and the fulltext task continues with
  the legal-OA Fulltext MCP instead of failing.
- The Fulltext MCP resolves more legal open-access sources per record:
  Unpaywall `oa_locations` (only when a contact email is configured via
  `LITERATURE_FULLTEXT_UNPAYWALL_EMAIL`; the source is skipped otherwise),
  arXiv (from `arxiv_id`, a `10.48550/arXiv.*` DOI, or an `arxiv:` repository
  id), and bioRxiv/medRxiv (a `biorxiv:`/`medrxiv:` repository id directly,
  or the public api.biorxiv.org details endpoint for a bare `10.1101` DOI),
  alongside the existing Europe PMC and caller-supplied candidate URLs.
- Outbound fulltext requests are now rate limited: requests to one host are
  serialized and spaced, per-host and workbench-wide hourly/daily caps
  protect the workstation's network address, and any host answering
  HTTP 403/429 is paused for a cooldown window while other hosts keep
  working — one publisher's block no longer disables the whole job.
  Rate-limit warnings surface in `fulltext_job_status`, and
  `fulltext_capabilities` lists the providers and the rate-limit policy.
- The `literature-manager` skill documents the fulltext attach sequence
  (Find Available PDF through the add-on first, then `fulltext_fetch_submit`,
  `fulltext_job_status`, and `zotero_apply_fulltext_handoff`), including the
  never-suggest-resolvers rule.
- Repeated `review` runs are incremental: the previous `ranked_all.json` in the
  output directory (or `--baseline`) is compared by stable evidence ID.
  Unchanged records keep citation and journal enrichment; added and updated
  records are written to `ranked_changed.json` for a follow-up import.
- `review` verifies DOI and PMID values against PubMed, the NCBI ID Converter,
  and Crossref (disable with `--no-verify`). Mismatches stay in the results,
  are flagged, and are ranked lower. `verify-identities` runs the same check
  on an existing ranked file. Phrase-level `relevance_score` (0–1) is recorded
  next to the existing additive score and used as a tie-break.
- `lookup-title` and `fetch-ids` retrieve known papers from PubMed into the
  same records schema as `search-pubmed`, so classic papers can be merged
  without hand-written E-utilities calls. `show` prints a compact table from a
  ranked or source JSON file.
- `enrich-easyscholar --max-seconds` stops starting new API calls after the
  budget and writes a partial result, keeping cache hits.

### Fixed

- `literature-manager --priority-recommendations` now resolves alias keys
  (bare DOI, DOI URL, `pmid:`, bare PMID) onto the DOI-first canonical stable
  evidence ID before applying `AI4S:Priority:*` tags, closing the remaining
  gap from the priority-recommendation ID mismatch ticket: the report
  renderer and the TypeScript project sync already accepted aliases, but the
  Python import path rejected them with `unknown evidence ID`. Alias keys
  matching no record, more than one record, or two different levels for one
  record are still errors, never a silent Priority 1.
- Fixes prepared as v0.3.1 landed on main after 0.3.0 and ship in this
  release (PR #48). That patch was not published on its own. The notes
  that follow cover the import-plan hash, the TLS handshake retry, OpenAlex
  degrade, and the Europe PMC probe budget; broader `plan-import` ID
  selection is under Changed.
- Import plans with mixed-case tags (for example `JCR:Q1` next to
  `import-run:...`) no longer fail the dry run with a hash mismatch: the
  runtime and the Python `plan-import` helper now both order strings by code
  point, normalize the same lists, and a cross-language test keeps them equal.
  The mismatch error no longer prints the expected hash; it asks to regenerate
  the plan instead.
- Python search and Zotero helpers retry a TLS handshake that is cut off
  (`UNEXPECTED_EOF`) with a smaller handshake and then TLS 1.2, keeping
  certificate verification on. `AI4S_TLS_COMPAT=1` starts in that mode.
- `review` keeps PubMed results and warns when OpenAlex is rate limited
  (HTTP 429) or fails, instead of ending without a report.
- `setup_status` gives Europe PMC a 15 s budget (others stay at 6 s), so a
  slow but healthy endpoint is no longer reported as needing the user.

### Changed

- The Zotero MCP initialize handshake name is `ai4s-literature-zotero`
  (PR #55), the same name `setup_status`, `zotero_whoami`, the plugin
  manifests, and `.mcp.json` already use. The process used to announce
  `literature-zotero-mcp`, which is also the retired desktop extension's
  name. Host entries already named `ai4s-literature-zotero` keep working
  after a restart. Rename a hand-written entry that still uses
  `literature-zotero-mcp` for this workbench; remove that name only when it
  is the retired extension. The npm package name and the on-disk data
  directory stay `literature-zotero-mcp`. Package, plugin, and add-on
  versions are 0.4.0.
- `review` is PubMed-only unless a free `OPENALEX_API_KEY` is configured. OpenAlex
  requests send `api_key` instead of the retired polite-pool `mailto`.
  `zotero_scholar` uses the same key when set. The key is not written into
  search artifacts. Queries that contain `*` or `?` use `search.exact` to avoid
  HTTP 400 from the stemmed `search` parameter.
- `plan-import --select-id` / `--selection-json` also accept a PMID, a bare DOI,
  or a doi.org URL, and an unknown ID error lists example IDs from the file
  (PR #48).
- `setup_status` confirms the Zotero Desktop add-on from that silent
  `presence.json` heartbeat rather than a ping job. A fresh heartbeat
  reports the add-on as loaded and running, with its version when present;
  a missing or stale heartbeat falls back to the config-file readout. No
  confirmation dialog appears in Zotero on the `setup_status` path, and
  there is no 5-second ping wait. The `ping` job type stays the explicit,
  confirmatory connectivity test.

## [0.3.0] - 2026-11-27

### Added

- A file-based job channel between the Zotero add-on and the MCP runtime
  (ping/ack), which later tools use to ask the add-on to do work (PR #38).
- `zotero_dedupe_plan`, a dry-run tool that proposes a Zotero duplicate-merge
  plan without writing (PR #39).
- One-step MCP metrics backfill for items already in a collection (PR #40).
- Native Zotero merge of a confirmed dedupe plan through the plugin jobs
  channel (PR #41).
- A metrics backfill preview menu in the Zotero add-on, and a confirm-and-apply
  path so a reviewed preview can be written in Zotero (PR #42).
- TLS trust fallback (system certificates, custom CA environment variables,
  and an explicit-only insecure override) plus `setup_status` network probes
  and a hidden-tool listing (PR #43).
- Onboarding self-check notes, server identity fields on `setup_status` and
  `zotero_whoami`, and guidance for the retired duplicate MCP (PR #44).
- README GIF and screenshots of the metrics columns, a PubMed search record,
  and the local setup page, with constrained image widths and tighter bilingual
  prose (PR #45).

### Changed

- `zotero_get_item` defaults are more concise, and the skills are tighter
  (PR #44).
- The Zotero Desktop add-on (`literature-metrics`) is aligned with the
  workbench at 0.3.0. This release includes functional add-on work: the jobs
  channel, native merge, and the metrics backfill preview and confirm menu
  (PRs #38, #41, #42).
- The README install sections were tightened, and earlier prose that had been
  shortened in PR #45 was restored (PR #47).

### Fixed

- Project sync is idempotent and incremental: unchanged reuse is skipped,
  historical bindings are kept, and shrinking a selection no longer drops
  membership or items (PR #35).
- After successful cloud writes, reads prefer the cloud until the local
  library catches up; local metrics-plan versions are refreshed (PR #36).
- `find_duplicates` applies its limit to the current batch and flags masters
  that sit outside it (PR #37).

## [0.2.1] - 2026-11-21

### Added

- A standalone Claude Desktop extension for the fulltext server, shipped as
  `ai4s-literature-fulltext-<version>.mcpb`. Desktop Chat install is now: upload
  the release zip for the four skills, then install both the Zotero and fulltext
  `.mcpb` files (PR #32).
- A CodeBuddy plugin manifest that starts MCP servers from
  `${CODEBUDDY_PLUGIN_ROOT}`. Official docs list this host; a live install has
  not been verified (PR #32).

### Changed

- INSTALL.md and the related README, getting-started, install-manifest, and
  setup-skill pages were rewritten after three agent install runs (Claude Code,
  ChatGPT desktop, and WorkBuddy). The guide now routes by the app the agent is
  running in, falls through to the next route when a step fails, and lists only
  missing keys (offer the local key page any time if all three are already set)
  (PR #31, refined in PR #32).
- Claude has three documented entry points: terminal Claude Code, the desktop
  Code tab (upload the release zip), and desktop Chat (skills from the zip;
  Zotero and fulltext tools from two separate `.mcpb` installs) (PR #32).
- README wording on main: the client prompt line is now Claude Code Terminal,
  ChatGPT, and WorkBuddy, with other hosts under "Others" / "其他"; the
  "No Evidence, No Conclusion" line was removed.
- The Zotero Desktop add-on (`literature-metrics`) version is aligned with
  the workbench at 0.2.1. There are no functional changes in the add-on since
  v0.2.0; this is a version and update-feed bump so the release asset and
  auto-update feed stay in step.

### Fixed

- Claude plugin MCP servers now start from `${CLAUDE_PLUGIN_ROOT}` instead of
  relative paths. Uploading the published v0.2.0 zip in the Claude desktop Code
  tab failed with "Connection closed", because the servers launched with
  `cwd: "."` in a scratch directory. Source entries still point at `dist`;
  release packaging rewrites them to `bundle` (PR #32).
- Codex marketplace install uses
  `codex plugin add ai4s-literature-workbench@ai4s-literature-workbench`. The
  previous `@personal` marketplace name was not registered, so plugin add
  failed (PR #31).

## [0.2.0] - 2026-11-19

### Added

- `zotero_tag_manager` scans duplicate and unused Zotero tags, then merges, renames, or deletes them only after a confirmed plan hash. Item edits and the semantic vocabulary (loser folded into the winner's aliases) land in one receipt. Priority, Article Type, JCR, CAS, and untargeted user tags stay put.
- The search helper no longer has to be installed by the user. A new tool, `install_search_helper`,
  downloads the pinned `uv` 0.13.7 for the user's system from GitHub, checks it against a SHA-256 kept
  in `runtime/src/lib/search-helper.ts`, and keeps it under the workbench's tools folder (per user;
  `LOCALAPPDATA` on Windows). If the computer has no Python 3.10 or newer, uv fetches Python 3.12 into
  its own per-user folder, with no `~/.local/bin` link and no Windows registry entry. The tool answers
  within about 40 seconds and finishes in the background. `setup_status` offers it (action
  `install_helper`) and reports `search_helper.run`, the quoted command that replaces `uv run` in
  bash/zsh and PowerShell. The research, manager and setup skills ask once and use that command; the
  official uv installer is now only the fallback. The workbench tool profile has 22 tools, 12 of them read-only.
- Zotero add-on 0.1.14: the update feed (`literature-metrics/update.json`) now carries a
  SHA-256 `update_hash`, and the release build fails when the feed does not describe the add-on
  it packages. Copies installed before 0.1.14 checked a retired repository and never updated;
  install the new file once by hand.
- Every release carries the add-on a second time as `literature-metrics.xpi`, so
  `releases/latest/download/literature-metrics.xpi` always gives the newest one. The setup page,
  `setup_status` and the install guide link to it and show the four install steps in Chinese
  and English.
- Reading the Zotero library on this computer needs no key and now survives opening Zotero after
  the tools started; `setup_status` says whether Zotero is closed or its "Allow other
  applications on this computer to communicate with Zotero" setting is off. Item children are
  read locally too.
- Saving to Zotero without a key when Zotero 10 or later is open (`ZOTEUS_LOCAL_WRITES`). Tested
  against a stand-in for the documented protocol only.
- `docs/dev/zotero-local-write-spike.md`: finding on an add-on write endpoint (not built).

### Changed

- Install guide: use the release archive only when its version is the same or newer than `version` in `.codex-plugin/plugin.json` on main. If the release is older, or it has no `ai4s-literature-workbench-<version>.zip`, use the source route and say so. v0.1.0 does publish `ai4s-literature-workbench-0.1.0.zip`. Installing that zip through a host is still untested.
- ChatGPT desktop is an install host. Try the Codex plugin commands when the `codex` CLI is available (unverified inside the app). Otherwise append the two servers from `.mcp.json` to `%USERPROFILE%\.codex\config.toml` (`~/.codex/config.toml` on Mac), after a backup, without dropping or duplicating entries. The file route was verified on Windows 11 with a source checkout. Skills are not loaded by that route. Mac, the plugin CLI, and archive `bundle/index.mjs` paths are unverified.
- WorkBuddy's `~/.workbuddy/mcp.json` route was verified on Windows 11 (both servers, `setup_status`, `install_search_helper` installing uv 0.13.7, a PubMed search writing `report.md`). The marketplace route, Mac, and archive bundle paths stay unverified. CodeBuddy stays unverified.
- The beginner prompt in `README.md` and `README_CN.md` names ChatGPT desktop and includes the raw `INSTALL.md` URL, for apps that cannot clone the repository.
- `literature-research` now searches OpenAlex with PubMed by default. The API is free and needs no key; a configured contact email is sent only as the polite-pool `mailto` and is not stored in the search plan. Results merge on DOI and PMID. Europe PMC is left as a follow-up.
- `report.md` is now a script-written search record (question, date, databases, exact queries, limits, hit/dedup/selected counts, and a selected-paper table). The agent no longer writes a bilingual mini-review at retrieval time. Synthesis belongs in `literature-writing`, or in a separate summary when the user asks for one.
- Priority 2 and 3 are judged by relevance to the search question during the relevance review. The `AI4S:Priority:1-3` tag contract is unchanged.
- Retrieval guidance no longer tells the agent to browse Web of Science or other campus databases. The supported Web of Science path is an official CSV/TSV export the user downloaded.
- README and README_CN: install by app (Claude Desktop `.mcpb`, a pasted prompt for the plugin hosts, Trae/Qoder by hand), what to expect before the first run, a symptom table and a plain FAQ, written separately in Chinese rather than translated. New `docs/getting-started.md` and `docs/getting-started_CN.md`; `onboarding.md` and `local-dashboard.md` moved to `docs/dev/`. `tests/readme-sync.test.mjs` fails when a README command is missing from `INSTALL.md`.
- `docs/dev/release-checklist.md`: the automated and manual release gates, with the three numbers to record per beginner run.

### Removed

- `database-browser-runtime/` (Playwright campus-network database browsing) and its CI, packaging, and install references. Open-access full text stays in `fulltext-runtime/`.
- DeepSeek Harness packaging (`dsh-plugin/`, the release tarball, and the install route). How to put it back is in `docs/dev/removed-surfaces.md`.

### Fixed

- The add-on status reads where an add-on updates from, not where its file was saved, so a
  download from the browser is no longer reported as "not from this project".
- `npm run package` no longer leaves an older `.xpi` in `dist/` for the release build to pick up.
- Windows bootstrap no longer splits a checkout path on spaces or non-ASCII characters. `scripts/spawn-command.mjs` starts the program directly instead of joining arguments for a shell (PR #27).

## [0.1.0] - 2026-09-30

Standalone first release covering delivered milestones M1–M5 (fresh-seed
migration, three-platform CI, shared onboarding core, local web wizard, local
status dashboard). Host product versions for Claude Code / Codex / WorkBuddy
are omitted (待 Frank 核对 / 未实测).

### Added

- Skills (`literature-research`, `literature-manager`, `literature-writing`),
  Zotero / Fulltext / database-browser runtimes, plugin manifests, and the
  first-party `literature-metrics` XPI source, migrated into this private
  repository as a fresh seed (M1). One-time parent hash baseline is archived
  in `docs/migration-from-parent.md` (commit `936b3cb`).
- Local web configuration wizard on the existing Zotero MCP HTTP transport
  (M4): loopback-only pairing-code session, credential verify/save for
  Zotero / PubMed / EasyScholar, CLI `scripts/onboard.mjs` retained.
- Local configuration status dashboard (M5): five sections (凭证 / MCP 构建产物 /
  Zotero Desktop XPI / 宿主线索 / 连接证据) with evidence-graded display.
  Unmeasured rows stay 未知 / 待人工核验 / 本轮未核验; 已连接 requires measured
  evidence.
- Three-platform CI (Windows, macOS, Linux) plus a secret-scan gate on every
  push/merge (M2).

### Changed

- None in this standalone first release. Parent `markets` / `sync` stay frozen
  in the parent repository; this checkout does not rewrite them.

### Deprecated

- None.

### Removed

- None. Parent history was never mirrored into this fresh seed; that is an
  exclusion, not a removal from this repository.

### Fixed

- None recorded as a user-facing fix in this first changelog. Platform CI
  follow-ups during M2/M4 stay in git history rather than as a separate
  released patch.

### Security

- Management routes: loopback-only; OAuth / non-loopback HTTP does not
  register them.
- Pairing code: 16 random bytes, 5-minute TTL, single use, constant-time
  compare, attempt limiting; never in URL or server log. Agents may relay
  **only** that code (D12); keys never enter chat.
- Session: 30-minute HttpOnly SameSite=Strict cookie; in-memory; discarded on
  restart. All management GET/POST require the session.
- Host / Origin / CSRF / DNS-rebinding checks cover management GET and POST.
- Credential paths follow R12: browser → local POST body; Zotero
  `Zotero-API-Key` Header; PubMed `api_key` / EasyScholar `secretKey` query
  parameters on official HTTPS checks only (D10). Local / browser URL,
  address bar, logs, errors, responses, reports, and chat must not contain
  plaintext keys or key-bearing URLs.
- Secret-scan gate: pinned automated scanner; any hit blocks push/merge.

## Non-goals (this release)

From Plan §3. This repository does **not** deliver:

- Zotero import-history pages (N1)
- Remote shared web / multi-user access (N2)
- WorkBuddy one-click install (N3); WorkBuddy / CodeBuddy remain
  **未实测 / 待人工核验**
- XPI feature expansion (N4)
- Parent-repository edits (N5, V10)
- Parent git-history mirror (N6)
- A new always-on dashboard process or Docker service (N7)
- Connectivity impersonation, or XPI install-state probing this round (N8)
- MCP tool-contract changes (N9)
- Parent → new-repository cutover (N10, Q4)
- New multi-agent install scripts such as `sync/install.*` (N11)
- Manual secret-scan waiver as a pass path (N12)

## Support matrix (draft)

Columns are **实测** vs **未实测**. This matrix does not promise that any
agent or any host can install the workbench.

| Target | 实测 | 未实测 / 待人工核验 |
| --- | --- | --- |
| Claude Code marketplace / plugin install path | Documented as 实测可装; V13 Frank smoke still due | Host product version 待 Frank 核对 |
| Codex marketplace / plugin add path | Documented as 实测可装; V13 Frank smoke still due | Host product version 待 Frank 核对 |
| Windows / macOS / Linux CI + secret-scan | M2/M5 CI jobs reported green | — |
| Local wizard + dashboard (loopback HTTP) | Implemented and covered by automated tests | V6/V7 browser sign-off is Frank’s |
| opencode | — | 未实测; docs only, no new install script |
| Antigravity | — | 未实测; docs only, no new install script |
| WorkBuddy MCP file (`~/.workbuddy/mcp.json`) | Windows 11: both servers, `setup_status`, `install_search_helper` (uv 0.13.7), PubMed search wrote `report.md` | Marketplace route; Mac; archive `bundle/index.mjs` paths |
| CodeBuddy | — | 未实测 |
| ChatGPT desktop MCP config (`config.toml`) | Windows 11, source checkout (`dist/index.js`). Skills are not loaded by this route | Plugin CLI inside the app; Mac; archive `bundle/index.mjs` paths |
| XPI installed inside Zotero Desktop | — | 本轮未核验 |
| Measured MCP “已连接” | — | Not displayed without measured evidence |
