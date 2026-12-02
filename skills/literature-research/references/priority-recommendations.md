# Relevance Priority Recommendations

During the relevance review of the selected records, write
`priority_recommendations.json`. Do not launch a separate paper-by-paper audit,
and do not write this judgment into `report.md`. After the file exists, re-run
`render-report` so the search record's Priority column matches.

## Generating a draft with `recommend-priority`

Do not invent IDs or hand-write the file from scratch. Start from the
deterministic draft and edit it:

```bash
uv run literature-research/scripts/literature_search.py recommend-priority \
  --ranked-json literature_run/ranked_all.json \
  --scope example-gene-cvd
```

`review` writes the same draft automatically (into the output directory,
next to `ranked_all.json`) unless `--no-priority-recommendations` is passed;
an existing hand-edited `priority_recommendations.json` is never overwritten —
delete it or re-run `recommend-priority` to regenerate.

The draft heuristic is transparent and intentionally compact:

- Priority 3 (capped at 5): phrase-level `relevance_score` >= 0.5 and an
  additive `score` >= half the best score in the run; a record whose
  `identity.status` is `mismatch` is never promoted to 3.
- Priority 2 (capped at 10): remaining records with `relevance_score` >= 0.25
  or an additive `score` >= half the best score; review-type articles get
  `high-value-review`, others `important-evidence`.
- Without `relevance_score` (older ranked files) the draft stays at
  Priority 2: the additive score alone cannot claim a direct question match.

The caps can be changed with `--max-priority-3` / `--max-priority-2`, and
`--review-depth` records the depth used (`metadata`, `abstract`, `mixed`,
`full-text`; default `abstract`). This is a **draft**, not a final judgment:
the user or agent is expected to edit it (promote, demote, or delete entries)
before it is final. Re-run `render-report` after editing.

Priority is a personal reading/use priority for one project, judged by
relevance to the search question:

- `1`: selected, but not a primary match for the question. This is the default.
- `2`: clearly relevant support: an important mechanism, method, dataset,
  review, or contrasting result for this question.
- `3`: directly addresses the search question. A must-read for this question.

Priority is not evidence quality, risk of bias, journal prestige, citation
count, or a reusable ranking across research questions. `rank` and
`score_reasons` may inform the decision but must not be converted mechanically
into stars.

## Compact Contract

```json
{
  "schema_version": "1.0",
  "artifact_type": "literature-priority-recommendations",
  "scope": "example-gene-cvd",
  "review_depth": "abstract",
  "default_for_selected": 1,
  "recommendations": {
    "doi:10.1000/core": {
      "priority": 3,
      "reason_codes": ["direct-question-match"]
    },
    "pmid:12345678": {
      "priority": 2,
      "reason_codes": ["important-mechanism"]
    }
  }
}
```

New files must use canonical stable evidence IDs: `doi:<normalized DOI>` when
there is a DOI, otherwise `pmid:<digits>`, otherwise the stable `source:` or
`title-sha256:` ID. DOI normalization lowercases, removes a DOI URL or `doi:`
prefix, and strips trailing whitespace and periods. The same identity is used
by TypeScript sync and Python report rendering.

For compatibility, bare DOIs, DOI URLs, `pmid:<digits>`, and bare PMIDs are
accepted as recommendation aliases. A PMID alias also resolves to a record
whose canonical ID is DOI-first. Unknown keys produce a sync error and a report
warning; ambiguous or conflicting aliases must be resolved, not silently
assigned Priority 1. `scope` is the project slug. `review_depth` is one of `metadata`, `abstract`, `mixed`, or
`full-text`. `default_for_selected` is always `1`.

Only Priority 2 and 3 overrides belong in `recommendations`; omitting Priority
1 papers keeps the artifact compact. Reason codes must be lower-kebab-case and
should normally come from this vocabulary:

- `direct-question-match`
- `essential-for-question`
- `important-mechanism`
- `important-method`
- `important-evidence`
- `high-value-review`
- `contrasting-evidence`
- `user-selected`

`direct-question-match` and `essential-for-question` are for Priority 3. The
others are for Priority 2, except `user-selected`, which records an explicit
user promotion. Do not add natural-language mini-reviews. The Zotero tag
contract is unchanged: `AI4S:Priority:1`, `AI4S:Priority:2`, and
`AI4S:Priority:3`.
