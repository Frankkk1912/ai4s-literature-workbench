# Literature Writing Contract

Use this reference when drafting review, proposal, manuscript, or background
sections from `literature-research` and Zotero handoff artifacts.

## Inputs

Use a built local review project scoped to the relevant Zotero collection or
item keys. Use `ranked_all.json` or ranked CSV for selection and `report.md`
for search provenance when starting from a literature search. Zotero matches
or sync receipts can supply item keys and library scope.

## Evidence Order

After `review_corpus_build` (or an equivalent fulltext/corpus status handoff),
honor **Pause 4** in `literature-writing/SKILL.md`: short status with file
paths, then close-read selected papers first / draft the outline / stop.

1. For reviews, proposal backgrounds, and introductions, always call `review_passages` with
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

## Proposal Background and Manuscript Introduction Standard

Use `proposal_background` for 开题报告背景 / 立项依据 or
`manuscript_introduction` for 论文引言. Cover the following moves in order.

| Move ID | Required content |
| --- | --- |
| `field_context` | 领域背景. Define the field and problem. In a proposal, establish why the problem merits study. |
| `mechanism` | 机制或关键关系. Explain the mechanism or relationship relevant to the question and state what remains uncertain. |
| `knowledge_gap` | 知识空白. State what the cited evidence leaves unresolved. Bound the gap to the reviewed literature and search scope. |
| `rationale_hypothesis` | 立项依据与研究假设. In a proposal, connect the gap and evidence to the proposed approach and a testable hypothesis or research question. |
| `study_aim` | 研究目的. In an introduction, state the study aim that addresses the gap and any prespecified hypothesis relevant to it. |

Pass the selected `writing_mode` to both validators.

| Writing mode | Required move IDs (in order) |
| --- | --- |
| `proposal_background` | `field_context`, `mechanism`, `knowledge_gap`, `rationale_hypothesis` |
| `manuscript_introduction` | `field_context`, `mechanism`, `knowledge_gap`, `study_aim` |

In JSON outlines, put the move ID in `sections[].section_id`. In Markdown
outlines, either start the heading with the English ID
(`## field_context 领域背景`) **or** use a recognized bilingual alias after an
optional number (`## 1. 研究背景`, `## 分子机制`, `## 知识空缺`, `## 研究目的` /
`## 立项依据`). Accepted aliases include 领域背景/研究背景/背景 →
`field_context`; 分子机制/机制 → `mechanism`; 知识空缺/知识空白/空白/缺口 →
`knowledge_gap`; 立项依据/假说/立题 → `rationale_hypothesis`; 研究目的/目的 →
`study_aim`. Put at least one claim citing a saved evidence card directly under
each required move. In the final move, cite the rationale supporting the
proposed hypothesis, question, or aim. The draft can carry the moves in
continuous prose. The agent checks their order and scientific content.

Every substantive claim must cite a saved evidence card with `[@EC-…]`.
Prefer cards promoted from verified close reading. Follow the Evidence Order
above when full text or close reading is unavailable. Place **仅有摘要** next
to each claim supported solely by abstract cards, in the same outline claim
and draft sentence before the closing punctuation. Keep the label in the
delivered prose and identify those claims and cards in the handoff.
An author's own aim, proposed hypothesis, or transition can stand without a
citation when it makes no assertion about prior research. Cite any scientific
premise used to motivate it.

### 交付前检查 / Pre-delivery checklist

Run and report these checks for both modes before handing over the draft.

1. **Moves.** Run `review_outline_check` with the selected mode. Resolve its
   errors and confirm all four moves appear in order in the draft. Report
   move coverage and the supporting card IDs for each move.
2. **Claim coverage.** Run `review_verify_draft` with the same mode. Review
   every substantive claim against its card quotes, including claims that
   share a paragraph with a citation. Resolve `uncited_paragraph` and
   `uncited_claim` warnings by citing the claims or confirming the passage
   is solely authorial or transitional. Report the disposition of these warnings.
3. **Abstract support.** Confirm every abstract-only claim has the visible
   **仅有摘要** label in the outline and draft. Report labeled claims and card
   IDs, or report that there were none, along with any full-text limitations.
4. **Verification.** Apply semantic verdicts with the same mode and rerun the
   checks after revisions. Report the final error and semantic verdict counts.
   A complete handoff has zero errors and zero partial, unsupported, or
   pending verdicts. If evidence or any check is unresolved, identify the
   outstanding gaps and label the handoff provisional.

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
