---
name: literature-writing
description: >-
  Write evidence-traced reviews, proposals, or manuscript sections from
  literature-research evidence or a Zotero collection. Use for scientific
  synthesis, bilingual prose, claim and citation audits, and manuscript
  exports under the No Evidence, No Conclusion policy.
---

# Literature Writing

## Step 0: Check Your Tools and Inputs

Before drafting, call `setup_status` (from the `ai4s-literature-zotero`
server) with `language` (`zh` or `en`) to match the user. If it is not in your
tool list, stop. Do not claim that basic features work and do not invent setup
steps. Tell the user, in the language they write in and without component
names: "My search tools are not connected yet." Then give one next action: use
the `xpolar-setup` skill, which connects them (and if that skill is missing too,
follow the route for their app in `INSTALL.md` in the plugin root). Continue
only once `setup_status` answers.

For a review, proposal background, or introduction, identify the working Zotero collection or item
keys and follow the close-reading workflow below. When the starting point is a
literature search, confirm the saved `ranked_all.json` (or `.csv`) and `report.md`
exist. Use them for paper selection and search provenance. Use existing Zotero
matches or `literature-manager` to resolve keys. If neither a working collection
nor saved search evidence is available, use `literature-research` to gather
sources before writing. Never ask for a key in chat.

## Overview
Use this skill to write scientific prose from evidence cards in a local review
project. Search and library handoffs help define the scope and audit the sources.

The hard rule is **No Evidence, No Conclusion**. Every claim must trace to saved
evidence, not memory, plausible mechanisms, or library metadata alone.

## Dependencies
- `literature-research`: required in search-based writing for the search record,
  ranked evidence, abstracts, and source links.
- `literature-manager`: optional for Zotero keys, collection metadata,
  duplicate status, tags, and note handoffs.
- `documents:documents`: use only after Markdown prose is stable and the user
  asks for a DOCX or Word-targeted artifact.
- `nature-figure`: use only when the writing needs a manuscript-grade evidence
  figure or visual summary.

Read `references/writing-contract.md` for input/output and quality-gate rules.
Read `references/citation-policy.md` when citation placeholders, reference
tables, or final citation ordering matter.
Read `references/draft-markers-and-export.md` for claim outlines, draft
verification, and citation export.

## Writing Modes
- Review section: synthesize themes across verified evidence and mark conflicts.
- Proposal background (开题报告背景 / 立项依据): establish the problem, explain
  the relevant mechanism, identify the gap, and justify a testable hypothesis
  or research question. Use `writing_mode: "proposal_background"`.
- Manuscript introduction (论文引言): move from field context through the
  relevant mechanism and knowledge gap to the study aim. Use
  `writing_mode: "manuscript_introduction"`.
- Discussion support: compare findings against prior evidence and separate
  direct support from speculation.
- Bilingual report prose: write rigorous English/Chinese sections while
  preserving scientific terminology and evidence traceability.

## User confirmation pause (Pause 4)

Do not jump from a fresh corpus inventory straight into a long outline-and-draft
pass without asking. After fulltext / corpus status is known — typically right
after `review_corpus_build`, or after `literature-manager` reports fulltext
attach status — **stop** with a short status (project slug, full-text /
abstract / missing-PDF counts, and the corpus or job receipt paths). Keep those
details in files; do not dump paper lists into chat. Offer:

1. **Close-read selected papers first** (default for this skill's
   close-reading-first plan) — continue with `review_passages` /
   `close_reading_*` below.
2. **Draft the outline** — build `outline.json` or a Markdown outline next,
   still citing saved evidence cards per `references/writing-contract.md`
   (close-reading remains required before substantive claims when units exist).
3. **Stop here** — leave the corpus inventory on disk; no outline or draft yet.

Skip this pause only when the user already chose outline vs close-read (or asked
only for a narrowly scoped export/check). Earlier pauses (search plan, Zotero
import, Agent Tags vs fulltext) live in `literature-research` and
`literature-manager`; do not re-run that whole chain here.

## Close-Reading-First Workflow for Reviews, Proposal Backgrounds, and Introductions

1. Resolve the Zotero library and collection or item keys. Call
   `review_project_init` with the review question and scope, then
   `review_corpus_build` to inventory full text, abstracts, and missing PDFs.
   `review_corpus_build` and `close_reading_prepare` read local PDFs from the
   Zotero data directory. They find it from `ZOTERO_DATA_DIR`, the running
   local API, Zotero's prefs, or `~/Zotero`. Pass `zotero_data_dir` only when
   that detection is wrong. Then honor **Pause 4** above before outlining or a
   deep close-read pass.
2. For each review, proposal background, or introduction, call `review_passages` with
   `source: "close_reading"` and the project slug before outlining. The tool
   automatically displays verified local units that match the current corpus
   source. Browse the returned `candidates` as the primary evidence pool. Use
   `item_keys`, `section`, and `offset` to inspect relevant quotes and locators.
   Page through the item inventory with `item_offset` as needed. For in-scope
   items with `reading_status: "missing"`, check for synced notes with
   `close_reading_import_notes`. It re-verifies managed `AI4S-CloseReading` notes
   on this machine. Re-run `review_passages` for imported items. Investigate
   invalid readings and rejected quotes as evidence gaps.
3. Select quotes relevant to the planned claims. Call `close_reading_promote`
   with the same library and project `slug`, a candidate's `item_key` and
   `revision`, and `units` with the selected `unit_id`, `claim`, and
   `claim_type` (optionally `section`). Batch selections by item and revision.
   Use `review_evidence_list` to retrieve saved cards, including accepted or
   current duplicate card IDs. Keep **仅有摘要** visible in the outline, draft,
   and audit for `support_tier: "abstract"` evidence.
4. For gaps where a PDF exists, first use `close_reading_prepare`,
   `close_reading_text`, and `close_reading_submit` to save verified quotes,
   then browse and promote them. Cached full-text passages or Zotero
   highlights can also be checked with `review_evidence_add`. Use the
   **仅有摘要 · Title/abstract-only fallback** only when the writing scope has
   no close reading and no PDF. Follow the fallback rules in
   `references/writing-contract.md`.
5. Draft `outline.json` or a Markdown bullet outline with evidence card
   citations. Run `review_outline_check` to find errors, gaps in coverage,
   single-source claims, and abstract-only support before drafting. For
   proposal backgrounds and introductions, pass `writing_mode` and mark the
   required moves using the IDs in `references/writing-contract.md`.
6. Cite substantive claims with `[@EC-…]` markers. Use `[@item:…]` for
   bibliographic references. Use verified evidence cards for findings,
   mechanisms, and other substantive claims.
7. Run `review_verify_draft` with the same `writing_mode` when using the
   deliverable standard. Read each skeleton sentence with its quotes.
   Submit a verdict and rationale with its ID and both hashes in
   `apply_semantic`. Revise unsupported claims, address partial support, and
   finish the pending verdicts before exporting.
8. For a proposal background or introduction, run and report the
   **交付前检查 / Pre-delivery checklist** in `references/writing-contract.md`.
   Call `review_export` in the requested format once the checks pass and
   include the bibliography audit. If the user requests Zotero evidence notes,
   use `zotero_apply_review_notes` to preview them and apply only the confirmed
   plan hash. Report any conflicts from the receipt.

## Common Mistakes
- Do not write a literature narrative from Zotero titles alone.
- Do not hide search limitations; state database coverage, time range, caps, and
  full-text status.
- Do not convert placeholders to numbered references before claim order and
  evidence coverage are stable.
- Do not treat `AI4S:Semantic:*` Agent Tags as claim evidence. They are compact
  navigation metadata. Trace every substantive conclusion to a saved card.
- Do not cite or reason from `AI4S-Summary` alone. It is a one-sentence
  title-and-abstract navigation aid. Exclude it, reading comments, and
  `ai_synthesis` from the evidence pool.
- Do not invent evidence-card or item keys, and do not export a collection
  review until `review_verify_draft` reports no errors.
- Do not skip Pause 4 after corpus/fulltext status is known, and do not assume
  the corpus was chosen in the same uninterrupted search→import→tag pass.
