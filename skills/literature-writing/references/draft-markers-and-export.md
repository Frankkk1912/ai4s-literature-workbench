# Draft markers, verification, and export

Use this path after a traceable review project already has `project.json`, a
built corpus, and verified evidence cards. Do not invent card IDs or item keys.
Do not treat `AI4S-Summary`, Agent Tags, titles, or search records as full-text
evidence. `[EV:n]` search-record placeholders remain compatible only as
`support_tier=search_record` and do not count as full-text support.

## Marker syntax

Cite a card or a corpus item in Markdown with Pandoc-like markers:

- `[@EC-ITEMKEY-0001]` — a verified evidence card
- `[@EC-ITEMKEY-0001, p. 1187]` — same card with a page locator (`p.`, `pp.`,
  `page`, `第…页`, or a bare label)
- `[@EC-ITEMKEY-0001; @EC-OTHER-0002]` — several cards in one cluster
- `[@item:ITEMKEY]` or `[@ITEMKEY]` — a corpus item when no card is needed
- Full-width brackets and punctuation are accepted: `［@EC-ITEMKEY-0001］`

Markers inside fenced or inline code are ignored. A marker must resolve to a
real card or corpus item before export.

## Workflow

1. Draft claims only from saved cards or current corpus items. Every claim-like
   sentence (numbers, comparisons, causal wording, in English or Chinese) needs
   a marker.
2. Call `review_verify_draft` with the project `slug` or `project_dir` and
   either `draft_text` or `draft_file`. Fix every `error` (unknown or fabricated
   keys, stale hashes, page or quote mismatches, number mismatches, uncited
   claims) before exporting. Warnings include abstract-only support; info
   includes single-source claims. Set `write_report: true` to save
   `verification.json` in the project directory. The `semantic_skeleton` is for
   a later human or model verdict (`supported` / `partial` / `unsupported`);
   leave `verdict` null until that pass.
3. Call `review_export` only after the audit is clean. `format` is `markdown`
   or `docx`. Citation style and locale default to `project.json` (`vancouver`
   and the project locale). Supported styles: Vancouver (default),
   `china-national-standard-gb-t-7714-2015-numeric` (GB/T 7714-2015), and
   `apa` (APA 7). Locales: `zh-CN`, `en-US`.
4. Outputs land under the project `exports/` directory:
   `draft.<style>.md` or `draft.<style>.docx`. The Markdown file has formatted
   in-text citations and a reference list. The Word file contains live Zotero
   fields (`ADDIN ZOTERO_ITEM CSL_CITATION` and `ADDIN ZOTERO_BIBL`) with
   formatted fallback text. Open it in Microsoft Word and use the Zotero plugin
   to refresh or restyle citations.
