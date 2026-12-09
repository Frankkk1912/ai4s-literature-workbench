# Literature Search Record

`report.md` is the search record. `render-report` writes it from the ranked
JSON and the query plan. Do not add prose, an evidence map, footnotes, or an
answer. `literature-manager` imports this file as the Zotero Note.

```markdown
# Literature search record

## Question
[the question as asked]

## Problem decomposition
- [Concept label] ([role], `concept-id`)
  - `search term` (free text or MeSH)
- Concepts in the PubMed query — `concept-id`

## Search
- Date: YYYY-MM-DD
- Databases: PubMed, OpenAlex
- PubMed query: `exact query`
- OpenAlex query: `exact query`
- Limits: 50 records per database; 30 selected after ranking
- Filters: none

## Counts
- PubMed: 120 hits, 50 retrieved
- OpenAlex: 84 hits, 50 retrieved
- Combined before deduplication: 100
- After DOI/PMID deduplication: 73
- Selected: 30

## Selected papers
| Rank | Title | Journal | Year | PMID | DOI | IF | JCR | CAS | Priority | Identity |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | Title | Journal | 2024 | 12345678 | 10.1000/example | 12.5 | Q1 | 1区 | 3 |  |

## Limitations
Capped at 50 records per database; 30 selected after ranking
```

The Problem decomposition section appears for runs with a saved decomposition.

Databases list providers that actually ran, and name skipped ones with a
reason (for example `PubMed (OpenAlex skipped: no API key)`). Limitations
come from the real run (caps, skips, filters) or `待补` when none apply.
IF, JCR, and CAS come from the matched journal metrics (the bundled table, a
custom metrics file, or EasyScholar). A cell is left blank when that value
was not matched. The Priority column appears only when `priority_recommendations.json`
promotes at least one paper to 2 or 3; otherwise it is omitted so a column
of all-1 defaults is never mistaken for a reviewed judgment. After writing
that sidecar, re-run `render-report` before project sync so the Note matches
the tags.

Web of Science, when used, appears because the user supplied an official
CSV/TSV export. The record does not claim the agent searched the campus site.

## Where answers go

Scientific synthesis is not part of this file. Use `literature-writing` for a
review, proposal, or manuscript section. If the user explicitly asks for a
short summary of the retrieved set and does not want that skill, write a
separate `summary.md`. Leave `report.md` unchanged.
