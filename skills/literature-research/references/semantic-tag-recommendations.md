# Agent Tag Recommendations (no draft file)

There is no `semantic_tag_candidates.json` producer or consumer in this
repository. Do not invent that file during literature-research, and do not hand
a candidate JSON path to `literature-manager`.

When Frank enables Agent Tags after import or for an existing collection,
`literature-manager` owns **Pause 3** (recommend/preview tags vs fulltext vs
stop). Do not apply tags from this skill, and never treat sync as a tagging
step.

After the user chooses recommend/preview:

1. Call `zotero_semantic_tag_context` for the target item keys or collection.
2. Propose zero to four English tags per item (dimensions `topic`, `entity`,
   `method`, `mechanism`), following the selection rules below. Keep the
   preview in the agent turn or a short sidecar file — not a
   `semantic_tag_candidates.json` draft.
3. Wait for an explicit go-ahead, then hand the reconciled proposals to
   `literature-manager` for `zotero_apply_semantic_tags` with live versions and
   vocabulary revision.

`zotero_sync_literature_project` never writes Agent Tags; tagging remains a
separate opt-in workflow after Pause 3.

## Selection rules

- Use zero to four tags per paper; never fill a dimension merely to reach four.
- Dimensions are `topic`, `entity`, `method`, and `mechanism`.
- A narrow gene, protein, compound, cell type, organism, or assay is eligible
  only when it is a principal study subject.
- Prefer reusable concepts over title fragments, outcomes, directions of
  change, or one-off phrases.
- With a usable title and abstract, set `evidence_depth` to `title-abstract`.
- Without an abstract, set `evidence_depth` to `metadata-only`, use no more
  than two conservative tags, and never propose a `mechanism` tag.
- Zero candidates with reason code `no-confident-tag` is valid.
- Tags are navigation metadata, not evidence for a scientific conclusion.
