# Traceable reviews from Zotero

Initialize the project with `review_project_init` and build its corpus with
`review_corpus_build`. Local files live under
`<dataDir>/reviews/<user|group>-<library_id>/<slug>/`.
See the [evidence-card schema](../skills/literature-writing/references/evidence-card-schema.md)
for the project, corpus, page-cache, and evidence fields.

## Start reviews, proposal backgrounds, and introductions with close reading

1. Call `review_passages` with the project `slug` and `source: "close_reading"`.
   The writing skill does this before outlining. The tool displays verified
   highlights, underlines, and excerpts whose source matches the corpus.
   Filter with `item_keys`, `section`, or `query`. Page through quotes with
   `limit` and `offset` and through the 30-item inventory with `item_offset`.
2. For an item with a synced `AI4S-CloseReading` note and no local reading,
   call `close_reading_import_notes` with the item key and library. It verifies
   the note quotes on this machine. Run `review_passages` again for that item.
3. Call `close_reading_promote` with the project `slug`, candidate `item_key`
   and `revision`, and `units` containing each selected `unit_id`, `claim`, and
   `claim_type`. Use the same library as the browse call. Promotion locates
   the quote in the corpus again and returns the evidence card IDs. If the
   reading revision changed, refresh the list and review the selection again.
4. Use `review_evidence_list` to retrieve the saved cards. Cite those cards for
   substantive claims in the outline and draft. Keep **仅有摘要** visible for
   abstract-only readings and abstract-tier cards. Comments, sticky notes,
   `ai_synthesis`, and `AI4S-Summary` are excluded from claim support.

For gaps with a PDF, prepare a close reading or find a quote with the cached
corpus search. `review_passages` with `source: "annotations"` still lists Zotero
PDF highlights. Its `corpus_source: false` means the highlight comes from a
different attachment. Submit other candidate quotes through
`review_evidence_add` for the verbatim corpus check.

Use the **仅有摘要 · Title/abstract-only fallback** only when the writing scope
has no close reading and no PDF. Use titles and ranked abstracts for framing.
For substantive claims, save evidence cards from verified corpus abstract
quotes. A PDF with no usable text or an unknown attachment status is an
evidence gap. A saved abstract-only reading remains available to browse and
promote at the abstract tier.

## Check the outline

Save a JSON outline as `outline.json` and call `review_outline_check` with the
project slug. A section can have a title and must have a `claims` array.

```json
{
  "schema_version": "1.0",
  "sections": [
    {
      "title": "Findings",
      "claims": [
        {"claim_id": "C1", "text": "The study observed a plateau.", "card_ids": ["EC-ABCD1234-0001"]}
      ]
    }
  ]
}
```

For Markdown use `outline_text` or a project-relative `outline_file`.
Use headings and bullet claims, for example
`- The study observed a plateau [@EC-ABCD1234-0001].`
A direct `[@item:ABCD1234]` citation counts toward corpus coverage. Claim support
comes from the cited evidence cards. Unsupported sections and claims, empty
claims, and unresolved references are errors. The report also lists uncited
items, abstract-only support, and single-source claims.

## Verify the draft and apply semantic verdicts

Call `review_verify_draft` with the original Markdown and project selector
(`slug` or `project_dir`). It returns machine findings and a
`semantic_skeleton`. Compare each sentence with its supplied quotes and
submit `apply_semantic` with the same draft. Copy each skeleton entry's `id`,
`sentence_sha256`, and `quotes_sha256` and supply a `verdict` and `rationale`.
Apply validates the whole submission against the current skeleton before
writing `verification.json`. Supported verdicts record agreement, partial
verdicts add warnings, unsupported verdicts add errors, and omitted verdicts
remain pending. Repeated checks reuse saved verdicts for the same draft and
matching quotes.

## Proposal backgrounds and manuscript introductions

Set `writing_mode: "proposal_background"` for 开题报告背景 / 立项依据 or
`writing_mode: "manuscript_introduction"` for 论文引言 in `review_outline_check`
and in every `review_verify_draft` call, including `apply_semantic`. Both modes
use the same close-reading and evidence-card workflow as a review.

Outline the moves in this order.

1. `field_context` (领域背景)
2. `mechanism` (机制或关键关系)
3. `knowledge_gap` (知识空白)
4. `rationale_hypothesis` (立项依据与研究假设) for a proposal, or `study_aim`
   (研究目的) for an introduction

Use the exact move ID as `sections[].section_id` in JSON or at the start of
a Markdown heading, such as `## field_context 领域背景`. The outline check
reports `covered_moves` and `missing_moves`. Put at least one claim citing
a saved evidence card directly under each required move. The final draft can use
continuous prose.

Cite each substantive claim with `[@EC-…]` and prefer cards promoted from
verified close reading. When only abstract cards support a claim, put
**仅有摘要** in the same outline claim and draft sentence before the closing
punctuation. Missing labels are errors. Draft verification warns about
paragraphs and claim-like sentences without a verified card. Review each
warning and cite substantive claims. A stated aim, hypothesis, or transition
can stand alone when it makes no claim about prior research. Submit semantic
verdicts for the card-backed sentences in the skeleton. An `[@item:…]`
reference is bibliographic.
Omit `writing_mode` to use the plain review checks.

At handoff, report coverage of the four moves in order and their card IDs,
the disposition of citation warnings, the labeled abstract-only
claims and any source limits, and the final validator and semantic verdict
counts. Check each substantive claim against its quotes and confirm the gap
and closing aim or rationale match the evidence. Label the work provisional
if any check is unresolved. Follow the full checklist in the
[writing contract](../skills/literature-writing/references/writing-contract.md#交付前检查--pre-delivery-checklist).

## Export

Every `review_export` format writes a companion `*.audit.md` table with Zotero
key, DOI, PMID, citation count, support tier, and verification verdict.
Citation counts count each item once per citation cluster. Plain Markdown and
live-Zotero Word output use the selected citeproc style and locale.

- `docx` cleans common LaTeX markup in draft prose and preserves evidence-gap
  sections, visible **仅有摘要** labels, live Zotero citations, and the reference
  list. The Word export fixture checks that content, ZIP integrity, well-formed
  XML, and the required OOXML parts and relationships. For the supported markup
  and test details, see the [Word export check](../skills/literature-writing/references/draft-markers-and-export.md#word-export-check).
- `pandoc` writes Markdown with `[@citekey]` markers, a CSL-JSON bibliography with
  matching IDs, and the selected CSL style file. It uses available Better BibTeX
  keys and deterministic Zotero-based keys for missing or ambiguous matches.
  Run the returned Pandoc command with `--citeproc` from the exports directory.
- `rtf_scan` writes RTF with author, title, year, and optional page locators for
  the built-in Zotero RTF Scan. The scanner needs four-digit years. Resolve
  ambiguous matches in the Zotero wizard. [Zotero RTF Scan documentation](https://www.zotero.org/support/rtf_scan)
- `odf_scan` writes Markdown with Scannable Cite markers such as
  `{ | Author, 2022 | p. 12 | | zu:123:ABCD1234 }`. Group citations use `zg:`.
  Open or convert the text to ODT or DOCX before running the Zotero add-on.
  [Scannable Cite marker format](https://zotero-odf-scan.github.io/zotero-odf-scan/)

## Sync evidence notes

Run `zotero_apply_review_notes` with the project slug. The default dry run
previews one child note per item with evidence and saves a hashed plan under
`zotero-notes/`. Review its decisions and HTML, then call again with
`dry_run: false` and `confirm_plan_hash` set to the preview's `plan_hash`.

The tool writes `AI4S-Evidence: <slug>` notes with a project-and-parent marker
and one card marker per quote, page, and claim. It skips unchanged notes.
Updates require the previewed Zotero version and matching marker. A conflict
appears in the receipt, along with outcomes for the other items. Rerun the
approved plan after a retryable failure to resume from the Zotero state.
Generate a fresh preview if the evidence or expected Zotero version changed.
The tool is hidden in read-only mode.

## Close-read an item and reuse verified quotes

1. Call `close_reading_prepare` with the Zotero `item_key` and copy its
   `revision` into `close_reading_text` and `close_reading_submit`. Page
   through the prepared text with `attachment_key`, physical `page`,
   `offset`, and `limit`. For a local or linked PDF, prepare, corpus build,
   and import find the Zotero data directory themselves (`ZOTERO_DATA_DIR`,
   the running local API, Zotero prefs, or `~/Zotero`). Pass `zotero_data_dir`
   and `linked_attachment_base_dir` only to override that detection.
2. Submit `ai_excerpt` units with a caller-chosen `ref`, the verbatim
   `quote`, and its PDF `attachment_key`. Use those refs, saved unit IDs,
   or the annotation refs from `close_reading_annotations` in `sections`
   and in an `ai_synthesis` unit's `supports`. The current reading is stored
   in `reading.json` under
   `<dataDir>/close-readings/<user|group>-<library_id>/<item_key>/`, alongside
   its own `pages/` cache. Use `close_reading_get` to read the saved document.
3. Preview `zotero_apply_close_reading_notes` with the item key. Review the
   plan and apply with `dry_run: false` and `confirm_plan_hash`. Each item
   has one managed child note. If the note changed since the last write or
   this machine has no baseline, inspect it before using `takeover: true`
   in a fresh preview.
4. On another machine, sync the Zotero child note, then run
   `close_reading_import_notes` with the same item key. The tool checks each
   saved quote against the identified attachment and content hash, or the
   current abstract. Inspect any rejected units before reusing the reading.
5. Browse and promote the verified units in the built project as described
   above, then check the outline and draft against the saved evidence cards.

A reading labeled **仅有摘要** uses the abstract and has no PDF page numbers.
Its evidence cards have abstract support. Close reading uses existing PDF
text layers and can save annotations or comments from scanned PDFs. It uses
Zotero's annotation records, so annotations from external PDF readers become
visible after Zotero imports them. Zotero 6 and group libraries use the cloud
API for annotation reads. Cloud reads can omit unsynced annotations.
