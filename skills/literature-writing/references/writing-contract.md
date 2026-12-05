# Literature Writing Contract

Use this reference when drafting review, proposal, manuscript, or background
sections from `literature-research` and Zotero handoff artifacts.

## Inputs

Use a built local review project scoped to the relevant Zotero collection or
item keys. Use `ranked_all.json` or ranked CSV for selection and `report.md`
for search provenance when starting from a literature search. Zotero matches
or sync receipts can supply item keys and library scope.

## Evidence Order

1. For reviews and introductions, always call `review_passages` with
   `source: "close_reading"` to display eligible verified units before outlining.
   Filter by item or reading section and page through relevant candidates.
   `items` reports local reading, corpus text, and PDF status independently
   of candidate filters. Use `close_reading_import_notes` for missing local
   readings with synced managed notes, then browse the re-verified units.
2. Use the displayed close-reading units as the primary pool for selection.
   Call `close_reading_promote` for the chosen units in the specified review
   project. It checks the corpus source and quote and returns card IDs for
   accepted and current duplicate selections. Build the outline and draft
   from saved cards retrieved through `review_evidence_list`. Raw units,
   comments, sticky notes, `ai_synthesis`, and `AI4S-Summary` are excluded as
   manuscript citations.
3. For gaps with PDFs available, prepare and save close readings or verify
   quotes from cached full text with `review_evidence_add`. If a reading is
   invalid, out of date, or has no eligible units, address the source problem
   or record the gap. An empty candidate list alone gives no basis for fallback.
4. Only when there is no close reading and no PDF in the writing scope, label
   the output **仅有摘要 · Title/abstract-only fallback**. Check for synced notes
   and confirm PDF absence before taking this branch. An unreadable PDF or
   unknown attachment status is an evidence gap. Use saved titles and ranked
   abstracts for framing and to identify candidates. For any substantive
   claim, verify a quote in the project's saved abstract through
   `review_evidence_add` and cite the abstract card. If the sources lack
   Zotero matches or verified abstracts, limit the output to a provisional
   outline and evidence gaps until cards can be saved.

## Outputs

Default outputs are Markdown sections that can later be converted to DOCX or
manuscript format:

- `review_section.md`
- `proposal_background.md`
- `introduction.md`
- `references_to_check.md`, only when unresolved reference issues exist

When the user asks for a Word-ready artifact, draft in Markdown first, then route
to a document skill for DOCX rendering and visual QA.

## Claim Traceability

Every substantive scientific claim must trace to at least one saved evidence card.

- Use `[@EC-…]` in outlines and drafts. Reserve `[EV:12]` for search provenance.
- Preserve DOI/PMID/Zotero key metadata in a reference table.
- Keep **仅有摘要** visible for `abstract_only` readings and claims supported by
  abstract-tier cards, including readings that could only use an abstract
  because the attached PDF had no usable text.
- Separate established findings, mechanistic hypotheses, and speculative
  interpretation.

If a substantive paragraph has no card IDs, add evidence or remove the paragraph.

## Bilingual Style

Frank's final reports often need English/Chinese output. Keep terminology
rigorous and consistent:

- English first when drafting manuscript-facing prose unless the user asks for
  Chinese-first.
- Chinese explanation can follow as a clearly separated section or paragraph.
- Avoid loose translations of structural biology, omics, or clinical terms; use
  standard technical terminology.

## Quality Gate

Before delivery:

1. List the evidence IDs supporting each section.
2. Check that no claim rests only on Zotero metadata.
   This includes `AI4S-Summary`, Agent Tags, Priority, and journal metrics.
3. If unresolved citation gaps exist, mark them in `references_to_check.md`;
   otherwise do not create an empty file.
4. State search limits, database coverage, time range, and whether full text was
   verified.
