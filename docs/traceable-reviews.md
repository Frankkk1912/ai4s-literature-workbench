# Traceable reviews from Zotero

Initialize the project with `review_project_init` and build its corpus with
`review_corpus_build`. Local files live under
`<dataDir>/reviews/<user|group>-<library_id>/<slug>/`.
See the [evidence-card schema](../skills/literature-writing/references/evidence-card-schema.md)
for the project, corpus, page-cache, and evidence fields.

## Find and check evidence

`review_passages` searches the cached corpus. Set `source: "annotations"` to list
text highlights from the corpus PDFs in Zotero. You can filter by `item_keys`
or `query` and page through the candidates with `limit` and `offset`.
Candidates include the parent item key, attachment key, annotation key, quote,
comment, physical page when available, and Zotero's page label. A candidate
with `corpus_source: false` is from an attachment whose full text is outside
the current corpus source. Submit candidates through `review_evidence_add`
to locate the quote verbatim before citing an evidence card.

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

## Export

Every `review_export` format writes a companion `*.audit.md` table with Zotero
key, DOI, PMID, citation count, support tier, and verification verdict.
Citation counts count each item once per citation cluster. Plain Markdown and
live-Zotero Word output use the selected citeproc style and locale.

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
