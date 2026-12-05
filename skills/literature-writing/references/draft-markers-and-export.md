# Outlines, draft verification, and export

Start with a built review project. Browse `review_passages` with
`source: "close_reading"`, select verified quotes, and use
`close_reading_promote` to save them as evidence cards. For other Zotero PDF
highlights, use `source: "annotations"` and submit candidates through
`review_evidence_add` for the verbatim corpus check.

## Outline check

Call `review_outline_check` with the project slug. It reads `outline.json` by
default. Each entry in `sections[].claims[]` contains `claim_id`, `text`, and
`card_ids`. For Markdown, pass `outline_text` or a project-relative
`outline_file` ending in `.md` or `.markdown`. Use headings for sections and
bullets for claims. Attach card markers to each claim.

Fix empty and unsupported claims, unsupported sections, and unknown references.
Use the coverage gaps to review the corpus items the outline never cites.
A direct `[@item:KEY]` reference contributes to corpus coverage. Evidence-card
citations establish claim support and determine whether support is abstract-only
or comes from a single item.

## Marker syntax

- `[@EC-ITEMKEY-0001]` for a verified evidence card.
- `[@EC-ITEMKEY-0001, p. 1187]` for a card with a page locator. The parser also
  accepts `pp.`, `page`, `第…页`, and a bare label.
- `[@EC-ITEMKEY-0001; @EC-OTHER-0002]` for a cluster.
- `[@item:ITEMKEY]` or `[@ITEMKEY]` for a corpus item.
- `［@EC-ITEMKEY-0001］` for full-width brackets.

Markers in fenced or inline code are ignored. Reserve `[EV:n]` placeholders
for search-record provenance. Use card citations for both full-text and abstract
evidence. Keep **仅有摘要** visible when a claim relies on abstract support.

## Verification and export

1. Call `review_verify_draft` with `slug` or `project_dir` and either
   `draft_text` or `draft_file`. Fix errors for unknown references, stale
   sources, locator and quote mismatches, numeric mismatches, and uncited
   claims. Use `write_report: true` to save the machine audit and skeleton.
2. Compare each skeleton `sentence` with its `quotes`. Call
   `review_verify_draft` again with the same draft and an `apply_semantic`
   array. Each entry includes the skeleton's `id`, `sentence_sha256`, and
   `quotes_sha256`, plus `verdict` (`supported`, `partial`, or `unsupported`)
   and `rationale`. Apply saves `verification.json` even for a partial batch.
   An unsupported verdict adds an error. A partial verdict adds a warning.
   Use the pending count to track outstanding reviews.
3. Once errors are resolved and semantic review is complete, call
   `review_export`. It writes under `exports/` and returns a bibliography
   audit path, with key, DOI, PMID, citation count, support tier, and verdict.

| Format | Output |
| --- | --- |
| `markdown` | Markdown with formatted citations and references |
| `docx` | Word file with live Zotero citation and bibliography fields |
| `pandoc` | Markdown with Pandoc citekeys, a CSL-JSON bibliography, and the selected CSL style |
| `rtf_scan` | Rich Text Format for Zotero's built-in RTF Scan |
| `odf_scan` | Markdown text with item-linked Scannable Cite markers for the Zotero add-on |

Style and locale default to `project.json`. The default style is the official
Zotero Vancouver (`vancouver`); whether citations are superscript, bracketed
numbers or author-date is decided by the CSL style itself, never by this tool.
`style` accepts any CSL style ID or Zotero style URL, for example
`vancouver-superscript`, `apa`, `nature`, or
`china-national-standard-gb-t-7714-2015-numeric`; aliases such as `gbt7714` and
`apa7` also work. Vancouver, Vancouver superscript, APA 7 and GB/T 7714 are
bundled and render offline. Other IDs are fetched from
`https://www.zotero.org/styles/<id>` (falling back to the CSL styles repository)
and cached under `<dataDir>/csl-styles/`; offline with no cache, the export fails
with an error listing the bundled IDs. The Word `ZOTERO_PREF` style is the chosen
ID, so refreshing in Word keeps that style. Locale is `en-US` or `zh-CN`. For Pandoc, run the returned
`--citeproc` command from the exports directory with the companion files.

## Word export check

Use Markdown headings and evidence markers for the source draft. `docx`
unwraps common LaTeX text commands such as `\textbf{...}`, removes simple
math delimiters (`$...$`, `$$...$$`, `\(...\)`, `\[...\]`) and their grouping
braces, and cleans up `\\` line breaks. Use readable text or Unicode for
complex math. A legacy `\cite{key}` becomes a visible `[citation key: key]`
note. Resolve it to a verified `[@EC-…]` or `[@item:…]` marker before final
delivery so it has a live Zotero field and a bibliography entry.

The fixture test checks visible draft text, the evidence-gap heading and
section, the **仅有摘要** label, Zotero fields and locators, the reference list,
and abstract support in the bibliography audit. With Python 3 available, it
also checks ZIP integrity, parses every XML part, and checks the content types
and relationships for the main document, styles, and Zotero custom properties.

## Optional Zotero evidence notes

When requested, run `zotero_apply_review_notes` with the project slug to preview
one `AI4S-Evidence: <slug>` child note per parent with cards. Review the HTML and
decisions before applying with `dry_run: false` and `confirm_plan_hash` set to
the approved `plan_hash`. Read the receipt and use a new preview for changed
evidence or version conflicts. The tool is unavailable in read-only mode.
