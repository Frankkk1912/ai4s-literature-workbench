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
the `ai4s-setup` skill, which connects them (and if that skill is missing too,
follow the route for their app in `INSTALL.md` in the plugin root). Continue
only once `setup_status` answers.

For a traceable review from a Zotero library, follow the collection workflow
below. For writing from a literature search, use saved `ranked_all.json` (or
`.csv`) from `literature-research`. `report.md` is the search record
(question, queries, counts, and the selected-paper table). It is provenance,
not a draft answer. Confirm the ranked evidence exists. If it does not, stop
and say plainly: "I don't have saved evidence to write from yet." Then offer
to run `literature-research` first. Never draft from memory. Never ask for a
key in chat.

## Overview
Use this skill to write scientific prose from saved evidence in a local review
project or from the outputs of `literature-research` and `literature-manager`.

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

## Quick Start
Start from evidence files, not from a blank document:

```text
Inputs:
- ranked_all.json
- report.md
- optional zotero_sync_plan.json
- optional zotero_import_receipt.json

Output:
- review_section.md with [EV:<index>] and optional [ZOT:<key>] placeholders
- references_to_check.md only when weak, abstract-only, or unresolved citations exist
```

If the user asks for writing before evidence exists, route to
`literature-research` first. If evidence exists but Zotero keys are missing, use
`literature-manager` only for citation/library metadata.

## Workflow
1. Inventory inputs: ranked evidence JSON/CSV, the search record, Zotero match,
   sync, or import-receipt metadata, full-text notes, and user target format.
2. Build a claim outline. Each paragraph must list supporting evidence IDs
   before prose is drafted.
3. Draft in Markdown with placeholders such as `[EV:12]`, `[PMID:123]`,
   `[DOI:10.xxxx]`, and optional `[ZOT:ABCD1234]`.
4. Separate evidence tiers: established results, mechanistic interpretation,
   contradictions, limitations, and open questions.
5. Add a reference audit table with evidence ID, Zotero key, PMID, DOI, claim
   role, and verification status.
6. Inventory missing full text, weak matches, unsupported claims, and
   citation-order tasks. Create `references_to_check.md` only when this
   inventory is non-empty; otherwise record no extra audit artifact.
7. For DOCX output, hand the final Markdown to a document skill and verify
   rendered layout. When the draft is a traceable review from a Zotero
   collection, use `review_verify_draft` and then `review_export` instead of a
   generic document skill; see `references/draft-markers-and-export.md`.

Read `references/writing-contract.md` for input/output and quality-gate rules.
Read `references/citation-policy.md` when citation placeholders, reference
tables, or final citation ordering matter.
Read `references/draft-markers-and-export.md` for claim outlines, draft
verification, and citation export.

## Writing Modes
- Review section: synthesize themes across ranked evidence and mark conflicts.
- Proposal background: state problem, knowledge gap, rationale, and hypothesis
  with explicit evidence IDs.
- Manuscript introduction: move from field context to mechanism to study gap.
- Discussion support: compare findings against prior evidence and separate
  direct support from speculation.
- Bilingual report prose: write rigorous English/Chinese sections while
  preserving scientific terminology and evidence traceability.
- Traceable review from a Zotero collection: verify quotes, build a card-backed
  outline, and cite those cards in the manuscript.

## Traceable Review From a Zotero Collection

1. Resolve the Zotero library and collection or item keys. Call
   `review_project_init` with the review question and scope, then
   `review_corpus_build` to inventory full text, abstracts, and missing PDFs.
2. Use `review_passages` to locate candidate quotes. Use
   `source: "annotations"` for Zotero highlights. Submit quotes with a claim
   and claim type to `review_evidence_add` and keep the accepted card IDs.
   Retrieve existing cards with `review_evidence_list`.
3. Draft `outline.json` or a Markdown bullet outline with evidence card
   citations. Run `review_outline_check` to find errors, gaps in coverage,
   single-source claims, and abstract-only support before drafting.
4. Cite substantive claims with `[@EC-…]` markers. Use `[@item:…]` for
   bibliographic references. Use verified evidence cards for findings,
   mechanisms, and other substantive claims.
5. Run `review_verify_draft`. Read each skeleton sentence with its quotes.
   Submit a verdict and rationale with its ID and both hashes in
   `apply_semantic`. Revise unsupported claims, address partial support, and
   finish the pending verdicts before exporting.
6. Call `review_export` in the requested format and include the bibliography
   audit alongside the manuscript. If the user requests Zotero evidence notes,
   use `zotero_apply_review_notes` to preview them and apply only the confirmed
   plan hash. Report any conflicts from the receipt.

## Common Mistakes
- Do not write a literature narrative from Zotero titles alone.
- Do not hide search limitations; state database coverage, time range, caps, and
  full-text status.
- Do not convert placeholders to numbered references before claim order and
  evidence coverage are stable.
- Do not treat `AI4S:Semantic:*` Agent Tags as claim evidence. They are compact
  navigation metadata; trace every conclusion back to ranked evidence or
  verified full text.
- Do not cite or reason from `AI4S-Summary` alone. It is a one-sentence
  title-and-abstract navigation aid, not a replacement for the abstract or full
  text.
- Do not invent evidence-card or item keys, and do not export a collection
  review until `review_verify_draft` reports no errors.
