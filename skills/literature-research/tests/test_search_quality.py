#!/usr/bin/env python3
"""Unit tests for search_quality.py — no network calls."""

from __future__ import annotations

import json
import sys
import unittest
from pathlib import Path
from unittest.mock import patch

SCRIPT_DIR = Path(__file__).resolve().parent.parent / "scripts"
sys.path.insert(0, str(SCRIPT_DIR))

import search_quality as sq  # noqa: E402


class TestTitleAgreement(unittest.TestCase):
    def test_same_title_ignoring_punctuation(self) -> None:
        self.assertTrue(sq.titles_agree("Foo-bar: a study", "Foo bar a study"))

    def test_short_unrelated_titles_disagree(self) -> None:
        self.assertFalse(sq.titles_agree("Heart failure", "Liver cancer"))

    def test_containment_of_a_long_title(self) -> None:
        self.assertTrue(
            sq.titles_agree(
                "Glycosylphosphatidylinositol-specific phospholipase D in heart failure",
                "Glycosylphosphatidylinositol-specific phospholipase D in heart failure: a review",
            )
        )


class TestStableIdAndFingerprint(unittest.TestCase):
    def test_doi_preferred_over_pmid(self) -> None:
        self.assertEqual(sq.stable_evidence_id({"doi": "https://doi.org/10.1/ABC", "pmid": "123"}), "doi:10.1/abc")

    def test_fingerprint_ignores_rank_and_score(self) -> None:
        a = {"doi": "10.1/a", "title": "Hello", "year": 2020, "abstract": "x", "rank": 1, "score": 9}
        b = {"doi": "10.1/A", "title": "Hello", "year": 2020, "abstract": "x", "rank": 7, "score": 0}
        self.assertEqual(sq.record_fingerprint(a), sq.record_fingerprint(b))

    def test_fingerprint_changes_when_title_changes(self) -> None:
        a = {"doi": "10.1/a", "title": "Hello", "year": 2020}
        b = {"doi": "10.1/a", "title": "Goodbye", "year": 2020}
        self.assertNotEqual(sq.record_fingerprint(a), sq.record_fingerprint(b))


class TestIncrementalCompare(unittest.TestCase):
    def test_added_updated_unchanged_dropped(self) -> None:
        baseline = [
            {"doi": "10.1/keep", "title": "Keep me", "year": 2020, "abstract": "same"},
            {"doi": "10.1/old", "title": "Drop me", "year": 2019},
            {"doi": "10.1/edit", "title": "Old title", "year": 2021, "pmid": "1"},
        ]
        current = [
            {"doi": "10.1/keep", "title": "Keep me", "year": 2020, "abstract": "same", "score": 3},
            {"doi": "10.1/edit", "title": "New title", "year": 2021, "pmid": "1"},
            {"doi": "10.1/new", "title": "Brand new", "year": 2024},
        ]
        delta = sq.compare_ranked_runs(baseline, current)
        self.assertEqual(delta["added"], ["doi:10.1/new"])
        self.assertEqual(delta["dropped"], ["doi:10.1/old"])
        self.assertEqual(delta["unchanged"], ["doi:10.1/keep"])
        self.assertEqual(delta["updated"], [{"evidence_id": "doi:10.1/edit", "changed_fields": ["title"]}])

    def test_apply_copies_enrichment_for_unchanged(self) -> None:
        baseline = [
            {
                "doi": "10.1/keep",
                "title": "Keep me",
                "year": 2020,
                "citation": {"citation_count": 12, "provider": "crossref"},
            }
        ]
        current = [{"doi": "10.1/keep", "title": "Keep me", "year": 2020, "score": 4}]
        annotated, delta = sq.apply_incremental(current, baseline)
        self.assertEqual(annotated[0]["incremental"], "unchanged")
        self.assertEqual(annotated[0]["citation"]["citation_count"], 12)
        self.assertEqual(delta["counts"]["unchanged"], 1)

    def test_changed_records_omit_unchanged(self) -> None:
        records, _ = sq.apply_incremental(
            [
                {"doi": "10.1/a", "title": "A"},
                {"doi": "10.1/b", "title": "B new"},
            ],
            [
                {"doi": "10.1/a", "title": "A"},
                {"doi": "10.1/b", "title": "B old"},
            ],
        )
        changed = sq.changed_records(records)
        self.assertEqual([sq.stable_evidence_id(r) for r in changed], ["doi:10.1/b"])


class TestRelevance(unittest.TestCase):
    def test_title_phrase_is_one(self) -> None:
        result = sq.relevance_breakdown({"title": "EXAMPLE-GENE in heart disease", "abstract": ""}, ["EXAMPLE-GENE"])
        self.assertEqual(result["relevance_score"], 1.0)

    def test_substring_inside_another_word_does_not_count(self) -> None:
        result = sq.relevance_breakdown(
            {"title": "The criterion of success", "abstract": "no gene here"},
            ["ion"],
        )
        self.assertEqual(result["relevance_score"], 0.0)

    def test_abstract_only_is_half(self) -> None:
        result = sq.relevance_breakdown(
            {"title": "Heart disease", "abstract": "EXAMPLE-GENE expression is elevated"},
            ["EXAMPLE-GENE"],
        )
        self.assertEqual(result["relevance_score"], 0.5)

    def test_existing_additive_score_is_unchanged(self) -> None:
        # Imported lazily so literature_search can keep its public score contract.
        import literature_search as ls

        record = {
            "title": "EXAMPLE-GENE in heart disease",
            "abstract": "",
            "mesh_terms": [],
            "doi": "",
            "article_types": [],
            "year": 2023,
        }
        result = ls.score_record(record, ["EXAMPLE-GENE"])
        self.assertEqual(result["score"], 6.0 + 2.0)


class TestIdentityVerification(unittest.TestCase):
    def test_verified_when_pubmed_title_and_year_match(self) -> None:
        record = {"doi": "10.1/abc", "pmid": "111", "title": "A study of GPLD1", "year": 2021}
        summaries = {"111": {"pmid": "111", "title": "A study of GPLD1", "year": 2021, "doi": "10.1/abc"}}
        identity = sq.verify_record(record, summaries=summaries, idconv=[], crossref={})
        self.assertEqual(identity["status"], "verified")
        self.assertEqual(identity["pmid"]["status"], "verified")

    def test_mismatch_when_title_is_a_different_paper(self) -> None:
        record = {"doi": "10.1/abc", "pmid": "111", "title": "Completely unrelated oncology paper", "year": 2021}
        summaries = {"111": {"pmid": "111", "title": "A study of GPLD1 in heart failure", "year": 2021, "doi": "10.1/abc"}}
        identity = sq.verify_record(record, summaries=summaries, idconv=[], crossref={})
        self.assertEqual(identity["status"], "mismatch")
        self.assertTrue(any("title" in issue.lower() for issue in identity["issues"]))

    def test_mismatch_when_pmid_and_doi_resolve_differently(self) -> None:
        record = {"doi": "10.1/abc", "pmid": "111", "title": "A study of GPLD1", "year": 2021}
        summaries = {"111": {"pmid": "111", "title": "A study of GPLD1", "year": 2021, "doi": "10.9/other"}}
        idconv = [{"pmid": "111", "doi": "10.9/other"}, {"doi": "10.1/abc", "pmid": "999"}]
        identity = sq.verify_record(record, summaries=summaries, idconv=idconv, crossref={})
        self.assertEqual(identity["status"], "mismatch")

    def test_not_found_doi(self) -> None:
        record = {"doi": "10.1/missing", "title": "Invented paper", "year": 2024}
        identity = sq.verify_record(
            record,
            summaries={},
            idconv=[{"doi": "10.1/missing", "status": "error", "errmsg": "invalid id"}],
            crossref={},
        )
        self.assertEqual(identity["status"], "not_found")

    def test_unchecked_without_ids(self) -> None:
        identity = sq.verify_record({"title": "No identifiers"}, summaries={}, idconv=[], crossref={})
        self.assertEqual(identity["status"], "unchecked")

    def test_verify_records_uses_injected_fetcher_and_counts(self) -> None:
        calls: list[str] = []

        def request_text(url: str, rate_name: str, interval: float) -> str:
            calls.append(url)
            if "esummary" in url:
                return json.dumps(
                    {
                        "result": {
                            "111": {
                                "title": "A study of GPLD1",
                                "pubdate": "2021 Jan",
                                "articleids": [{"idtype": "doi", "value": "10.1/abc"}],
                            }
                        }
                    }
                )
            if "idconv" in url:
                return json.dumps({"status": "ok", "records": [{"pmid": "111", "doi": "10.1/abc"}]})
            raise AssertionError(f"unexpected URL {url}")

        records = [{"doi": "10.1/abc", "pmid": "111", "title": "A study of GPLD1", "year": 2021}]
        annotated, summary = sq.verify_records(records, request_text, check_crossref=False)
        self.assertEqual(annotated[0]["identity"]["status"], "verified")
        self.assertEqual(summary["counts"]["verified"], 1)
        self.assertTrue(any("esummary" in url for url in calls))

    def test_identity_penalty_only_for_mismatch(self) -> None:
        good = sq.apply_identity_penalty({"score": 10, "identity": {"status": "verified"}, "score_reasons": []})
        bad = sq.apply_identity_penalty({"score": 10, "identity": {"status": "mismatch"}, "score_reasons": []})
        self.assertEqual(good["score"], 10)
        self.assertEqual(bad["score"], 2.0)
        self.assertTrue(any("penalty" in reason for reason in bad["score_reasons"]))

    def test_sort_uses_relevance_as_tiebreak(self) -> None:
        records = [
            {"title": "a", "score": 5, "relevance_score": 0.2, "year": 2020},
            {"title": "b", "score": 5, "relevance_score": 0.9, "year": 2010},
            {"title": "c", "score": 4, "relevance_score": 1.0, "year": 2024},
        ]
        ordered = sq.sort_ranked(records)
        self.assertEqual([r["title"] for r in ordered], ["b", "a", "c"])
        self.assertEqual([r["rank"] for r in ordered], [1, 2, 3])


class TestFetcherParsers(unittest.TestCase):
    def test_parse_esummary_year_and_doi(self) -> None:
        payload = {
            "result": {
                "42": {
                    "title": "Hello",
                    "pubdate": "2020 Jun 1",
                    "articleids": [{"idtype": "doi", "value": "10.1/Z"}],
                    "authors": [{"name": "Doe J"}],
                }
            }
        }
        parsed = sq._parse_esummary(payload, "42")
        assert parsed is not None
        self.assertEqual(parsed["year"], 2020)
        self.assertEqual(parsed["doi"], "10.1/z")

    def test_fetch_crossref_work_reads_title_and_year(self) -> None:
        def request_text(url: str, rate_name: str, interval: float) -> str:
            self.assertTrue("10.1" in url and "abc" in url)
            return json.dumps(
                {
                    "message": {
                        "title": ["A study of GPLD1"],
                        "issued": {"date-parts": [[2021, 4]]},
                        "author": [{"family": "Smith"}],
                    }
                }
            )

        work = sq.fetch_crossref_work("10.1/abc", request_text)
        assert work is not None
        self.assertEqual(work["year"], 2021)
        self.assertEqual(work["title"], "A study of GPLD1")


if __name__ == "__main__":
    unittest.main()
