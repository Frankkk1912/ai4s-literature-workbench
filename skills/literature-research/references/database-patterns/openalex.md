# OpenAlex Database Pattern

## Access Mode

- Use `literature_search.py search-openalex`, or `review` when
  `OPENALEX_API_KEY` (or `openalex_api_key` in the local config) is set.
- OpenAlex requires a free API key. Get one at https://openalex.org and set
  `OPENALEX_API_KEY`. The key is not written into `search_plan.json` or
  `report.md`.
- `review` is PubMed-only unless that key is configured. `--no-openalex` skips
  OpenAlex even when a key is present. A contact email is used only for
  Crossref's User-Agent, not as an OpenAlex credential.

## Effective Pattern

1. Record the exact OpenAlex search string in `search_plan.json` as
   `openalex_query`. The default is the PubMed query with field tags removed.
2. If the PubMed query contains a `"YYYY:YYYY"[dp]` limit, send that range as
   `publication_year` and record it under `openalex_filters`.
3. Run the search with an explicit `--limit`. The saved JSON stores the query,
   the filter, the reported hit count, and the retrieved records.
4. Merge with PubMed by DOI, then PMID. The stable evidence ID stays `doi:…`
   or `pmid:…`. Journal ISSNs from OpenAlex fill gaps so the bundled JCR table
   can still match.
5. Leave `report.md` as the script-written search record.

## Evidence Files

- Query plan JSON containing `openalex_query` and `openalex_filters`.
- OpenAlex records JSON from `search-openalex`.
- Ranked JSON/CSV after `merge-rank`.
- Search record `report.md`.

## Known Traps

- A capped `--limit` result is not exhaustive. OpenAlex hit counts and PubMed
  hit counts are not the same number.
- OpenAlex abstracts are rebuilt from the inverted index and can be incomplete.
- Do not treat an OpenAlex `type` of `preprint` as a peer-reviewed article.
