#!/usr/bin/env python3
"""Unit tests for literature_search.py — stdlib unittest, no network calls."""

from __future__ import annotations

import argparse
import contextlib
import csv
import io
import json
import os
import sys
import tempfile
import unittest
import xml.etree.ElementTree as ET
from copy import deepcopy
from pathlib import Path
from unittest.mock import patch
from urllib.parse import parse_qs, urlsplit

# Make the script importable
SCRIPT_DIR = Path(__file__).resolve().parent.parent / "scripts"
sys.path.insert(0, str(SCRIPT_DIR))

import literature_search as ls  # type: ignore[reportMissingImports]  # noqa: E402

FIXTURES = Path(__file__).resolve().parent / "fixtures"


class TestChineseOrInt(unittest.TestCase):
    def test_digit_string(self) -> None:
        self.assertEqual(ls.chinese_or_int("5"), 5)

    def test_simple_chinese(self) -> None:
        self.assertEqual(ls.chinese_or_int("三"), 3)

    def test_ten(self) -> None:
        self.assertEqual(ls.chinese_or_int("十"), 10)

    def test_twelve(self) -> None:
        self.assertEqual(ls.chinese_or_int("十二"), 12)

    def test_thirty(self) -> None:
        self.assertEqual(ls.chinese_or_int("三十"), 30)

    def test_twenty_three(self) -> None:
        self.assertEqual(ls.chinese_or_int("二十三"), 23)

    def test_unknown(self) -> None:
        self.assertIsNone(ls.chinese_or_int("零"))


class TestDetectYearRange(unittest.TestCase):
    def test_english_past_years(self) -> None:
        with patch.object(ls, "_current_year", return_value=2026):
            result = ls.detect_year_range("past 5 years")
            self.assertEqual(result, {"start_year": 2022, "end_year": 2026})

    def test_chinese_year_range(self) -> None:
        with patch.object(ls, "_current_year", return_value=2026):
            result = ls.detect_year_range("过去五年")
            self.assertEqual(result, {"start_year": 2022, "end_year": 2026})

    def test_chinese_near_years(self) -> None:
        with patch.object(ls, "_current_year", return_value=2026):
            result = ls.detect_year_range("近三年")
            self.assertEqual(result, {"start_year": 2024, "end_year": 2026})

    def test_explicit_range(self) -> None:
        result = ls.detect_year_range("2019-2024")
        self.assertEqual(result, {"start_year": 2019, "end_year": 2024})

    def test_no_range(self) -> None:
        self.assertIsNone(ls.detect_year_range("EXAMPLE-GENE cardiovascular disease"))


class TestExtractCandidateTerms(unittest.TestCase):
    def test_ascii_terms(self) -> None:
        result = ls.extract_candidate_terms("EXAMPLE-GENE in cardiovascular disease")
        self.assertIn("EXAMPLE-GENE", result)
        self.assertNotIn("in", result)  # stopword

    def test_cjk_terms(self) -> None:
        result = ls.extract_candidate_terms("检索EXAMPLE-GENE在心血管疾病中的作用")
        self.assertIn("EXAMPLE-GENE", result)
        # CJK extraction captures continuous runs (no dictionary segmentation)
        self.assertIn("检索", result)
        self.assertIn("在心血管疾病中的作用", result)

    def test_mixed_terms(self) -> None:
        result = ls.extract_candidate_terms("过去五年EXAMPLE-GENE在心肌病和心衰中的作用")
        self.assertIn("EXAMPLE-GENE", result)
        # CJK runs are captured as continuous chunks; expand-query handles domain splitting
        self.assertTrue(any("心肌病" in term for term in result))

    def test_no_duplicates(self) -> None:
        result = ls.extract_candidate_terms("EXAMPLE-GENE EXAMPLE-GENE")
        self.assertEqual(result.count("EXAMPLE-GENE"), 1)


class TestNormalizeISSN(unittest.TestCase):
    def test_eight_digit(self) -> None:
        self.assertEqual(ls.normalize_issn("12345679"), "1234-5679")

    def test_already_dashed(self) -> None:
        self.assertEqual(ls.normalize_issn("1234-5679"), "1234-5679")

    def test_with_x(self) -> None:
        self.assertEqual(ls.normalize_issn("1234567x"), "1234-567X")

    def test_short(self) -> None:
        self.assertEqual(ls.normalize_issn("123"), "123")


class TestParsePubMedXML(unittest.TestCase):
    def setUp(self) -> None:
        xml_path = FIXTURES / "pubmed_sample.xml"
        self.records = ls.parse_pubmed_xml(xml_path.read_text(encoding="utf-8"))

    def test_record_count(self) -> None:
        self.assertEqual(len(self.records), 2)

    def test_first_record_fields(self) -> None:
        rec = self.records[0]
        self.assertEqual(rec["id"], "12345678")
        self.assertIn("EXAMPLE-GENE", rec["title"])
        self.assertEqual(rec["year"], 2023)
        self.assertEqual(rec["doi"], "10.1234/jcr.2023.001")
        self.assertIn("1234-5679", rec["issns"])
        self.assertIn("EXAMPLE-GENE protein, human", rec["mesh_terms"])
        self.assertIn("Heart Failure", rec["mesh_terms"])
        self.assertEqual(rec["volume"], "133")
        self.assertEqual(rec["issue"], "5")
        self.assertEqual(rec["pages"], "e123–e134")

    def test_second_record_review(self) -> None:
        rec = self.records[1]
        self.assertIn("Review", rec["article_types"])


class TestParseArxivXML(unittest.TestCase):
    def setUp(self) -> None:
        xml_path = FIXTURES / "arxiv_sample.xml"
        self.records = ls.parse_arxiv_xml(xml_path.read_text(encoding="utf-8"))

    def test_record_count(self) -> None:
        self.assertEqual(len(self.records), 1)

    def test_record_fields(self) -> None:
        rec = self.records[0]
        self.assertEqual(rec["id"], "2301.01234v1")
        self.assertIn("EXAMPLE-GENE", rec["title"])
        self.assertEqual(rec["year"], 2023)
        self.assertEqual(rec["source"], "arxiv")
        self.assertIn("preprint", rec["article_types"])


class TestNormalizeWosExportRecord(unittest.TestCase):
    def test_tsv_parsing(self) -> None:
        rows = ls.read_delimited_rows(FIXTURES / "wos_sample.tsv")
        self.assertEqual(len(rows), 1)
        record = ls.normalize_wos_export_record(rows[0])
        self.assertIn("EXAMPLE-GENE", record["title"])
        self.assertEqual(record["year"], 2024)
        self.assertEqual(record["doi"], "10.1161/CIRCRES.2024.001")
        self.assertIn("0009-7330", record["issns"])


class TestImportWosExportBatches(unittest.TestCase):
    def test_merges_batches_and_deduplicates_by_ut_then_doi(self) -> None:
        header = "Article Title\tUT (Unique WOS ID)\tDOI\tPublication Year\n"
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            first = root / "batch-0001.txt"
            second = root / "batch-0002.txt"
            output = root / "wos.json"
            first.write_text(
                header
                + "First paper\tWOS:0001\t10.1000/first\t2024\n"
                + "Second paper\t\t10.1000/second\t2023\n",
                encoding="utf-8",
            )
            second.write_text(
                header
                + "First paper duplicate\tWOS:0001\t10.1000/first\t2024\n"
                + "Second paper duplicate\t\t10.1000/second\t2023\n"
                + "Third paper\tWOS:0003\t10.1000/third\t2022\n",
                encoding="utf-8",
            )
            ls.command_import_wos_export(
                argparse.Namespace(input=[first, second], query="TS=(example)", limit=10, output=output)
            )
            payload = json.loads(output.read_text(encoding="utf-8"))

        self.assertEqual(payload["count"], 3)
        self.assertEqual(payload["duplicate_records_skipped"], 2)
        self.assertEqual([record["id"] for record in payload["records"]], ["WOS:0001", "", "WOS:0003"])
        self.assertEqual(len(payload["input_files"]), 2)


class TestDeduplicate(unittest.TestCase):
    def test_doi_dedup(self) -> None:
        records = [
            {"doi": "10.1/test", "title": "Test Paper", "source": "pubmed"},
            {"doi": "10.1/test", "title": "Test Paper", "source": "wos"},
        ]
        result = ls.deduplicate(records)
        self.assertEqual(len(result), 1)

    def test_title_dedup(self) -> None:
        records = [
            {"doi": "", "title": "A Study of EXAMPLE-GENE", "source": "pubmed"},
            {"doi": "", "title": "A Study of EXAMPLE-GENE", "source": "arxiv"},
        ]
        result = ls.deduplicate(records)
        self.assertEqual(len(result), 1)

    def test_different_papers(self) -> None:
        records = [
            {"doi": "10.1/a", "title": "Paper A", "source": "pubmed"},
            {"doi": "10.1/b", "title": "Paper B", "source": "wos"},
        ]
        result = ls.deduplicate(records)
        self.assertEqual(len(result), 2)


class TestScoreRecord(unittest.TestCase):
    def test_title_match(self) -> None:
        record = {"title": "EXAMPLE-GENE in heart disease", "abstract": "", "mesh_terms": [], "doi": "", "article_types": [], "year": 2023}
        result = ls.score_record(record, ["EXAMPLE-GENE"])
        self.assertIn("title matches 'EXAMPLE-GENE'", result["score_reasons"])
        self.assertEqual(result["score"], 6.0 + 2.0)  # title + recency(5yr)

    def test_abstract_match(self) -> None:
        record = {"title": "Heart disease", "abstract": "EXAMPLE-GENE expression is elevated", "mesh_terms": [], "doi": "", "article_types": [], "year": 2020}
        result = ls.score_record(record, ["EXAMPLE-GENE"])
        self.assertIn("abstract matches 'EXAMPLE-GENE'", result["score_reasons"])

    def test_mesh_match(self) -> None:
        record = {"title": "Study", "abstract": "Findings", "mesh_terms": ["EXAMPLE-GENE protein, human"], "doi": "", "article_types": [], "year": 2020}
        result = ls.score_record(record, ["EXAMPLE-GENE"])
        self.assertIn("MeSH matches 'EXAMPLE-GENE'", result["score_reasons"])

    def test_review_bonus(self) -> None:
        record = {"title": "Review", "abstract": "", "mesh_terms": [], "doi": "10.1/r", "article_types": ["Review"], "year": 2023}
        result = ls.score_record(record, ["EXAMPLE-GENE"])
        self.assertIn("review article", result["score_reasons"])

    def test_citation_weight_none(self) -> None:
        record = {"title": "EXAMPLE-GENE study", "abstract": "", "mesh_terms": [], "doi": "", "article_types": [], "year": 2023,
                  "citation": {"provider": "semantic-scholar", "citation_count": 100, "influential_citation_count": 10}}
        result = ls.score_record(record, ["EXAMPLE-GENE"], citation_weight="none")
        # Citation count should appear in reasons but NOT change score
        self.assertIn("citation count: 100 (not weighted)", result["score_reasons"])
        self.assertEqual(result["score"], 6.0 + 2.0)  # title + recency only

    def test_citation_weight_log(self) -> None:
        record = {"title": "EXAMPLE-GENE study", "abstract": "", "mesh_terms": [], "doi": "", "article_types": [], "year": 2023,
                  "citation": {"provider": "semantic-scholar", "citation_count": 99, "influential_citation_count": 5}}
        result = ls.score_record(record, ["EXAMPLE-GENE"], citation_weight="log")
        import math
        expected_bonus = min(5.0, math.log10(99 + 1))
        self.assertAlmostEqual(result["score"], 6.0 + 2.0 + round(expected_bonus, 2), places=1)
        self.assertTrue(any("citation count log-scaled" in r for r in result["score_reasons"]))

    def test_citation_weight_bucket_high(self) -> None:
        record = {"title": "EXAMPLE-GENE study", "abstract": "", "mesh_terms": [], "doi": "", "article_types": [], "year": 2023,
                  "citation": {"provider": "semantic-scholar", "citation_count": 100, "influential_citation_count": 15}}
        result = ls.score_record(record, ["EXAMPLE-GENE"], citation_weight="bucket")
        # influential >= 10 → +3, citations >= 50 → +2
        self.assertEqual(result["score"], 6.0 + 2.0 + 3.0 + 2.0)

    def test_citation_weight_bucket_medium(self) -> None:
        record = {"title": "EXAMPLE-GENE study", "abstract": "", "mesh_terms": [], "doi": "", "article_types": [], "year": 2023,
                  "citation": {"provider": "semantic-scholar", "citation_count": 30, "influential_citation_count": 3}}
        result = ls.score_record(record, ["EXAMPLE-GENE"], citation_weight="bucket")
        # citations >= 10 → +1, no influential bonus
        self.assertEqual(result["score"], 6.0 + 2.0 + 1.0)

    def test_citation_weight_no_data(self) -> None:
        record = {"title": "EXAMPLE-GENE study", "abstract": "", "mesh_terms": [], "doi": "", "article_types": [], "year": 2023}
        result = ls.score_record(record, ["EXAMPLE-GENE"], citation_weight="log")
        # Should not crash; should note unavailable
        self.assertTrue(any("unavailable" in r for r in result["score_reasons"]))


class TestMetricMatches(unittest.TestCase):
    def test_load_chinese_jcr_2025_columns(self) -> None:
        with tempfile.NamedTemporaryFile(mode="w", suffix=".csv", delete=False, encoding="utf-8") as tmp:
            tmp.write("全称,简称,Index类型,主要学科,影响因子,Q分区,ISSN,Rank\n")
            tmp.write("LANCET,LANCET,SCIE,\"MEDICINE, GENERAL & INTERNAL\",109.0,Q1,0140-6736,3\n")
            path = tmp.name
        try:
            metrics = ls.load_journal_metrics(path)
            self.assertEqual(metrics[0]["journal"], "LANCET")
            self.assertEqual(metrics[0]["jcr_zone"], "Q1")
            self.assertEqual(metrics[0]["impact_factor"], "109.0")
            self.assertTrue(ls.metric_matches(metrics[0], None, ["Q1"], 100.0, None))
            self.assertFalse(ls.metric_matches(metrics[0], None, ["Q2"], 100.0, None))
        finally:
            Path(path).unlink(missing_ok=True)

    def test_cas_zone_match(self) -> None:
        metric = {"cas_zone": "1区", "jcr_zone": "Q1", "impact_factor": "15.0"}
        self.assertTrue(ls.metric_matches(metric, ["1区"], None, None, None))

    def test_cas_zone_mismatch(self) -> None:
        metric = {"cas_zone": "2区", "jcr_zone": "Q1", "impact_factor": "5.0"}
        self.assertFalse(ls.metric_matches(metric, ["1区"], None, None, None))

    def test_if_range(self) -> None:
        metric = {"cas_zone": "", "jcr_zone": "", "impact_factor": "10.0"}
        self.assertTrue(ls.metric_matches(metric, None, None, 5.0, 15.0))
        self.assertFalse(ls.metric_matches(metric, None, None, 12.0, None))

    def test_no_if_excluded(self) -> None:
        metric = {"cas_zone": "", "jcr_zone": "", "impact_factor": ""}
        self.assertFalse(ls.metric_matches(metric, None, None, 1.0, None))


class TestCompactSpace(unittest.TestCase):
    def test_collapse(self) -> None:
        self.assertEqual(ls.compact_space("  hello   world  "), "hello world")

    def test_empty(self) -> None:
        self.assertEqual(ls.compact_space(""), "")

    def test_none(self) -> None:
        self.assertEqual(ls.compact_space(None), "")


class TestMergeRankEndToEnd(unittest.TestCase):
    """End-to-end merge-rank test using fixture JSON files (no HTTP)."""

    def test_merge_rank_from_fixtures(self) -> None:
        ranked_data = ls.load_json(FIXTURES / "ranked_sample.json")
        records = ranked_data["records"]
        terms = ranked_data["ranking_terms"]
        # Re-score and re-rank
        scored = [ls.score_record(dict(r), terms) for r in records]
        scored.sort(key=lambda r: r["score"], reverse=True)
        # Top record should have EXAMPLE-GENE in title
        self.assertIn("EXAMPLE-GENE", scored[0]["title"])

    def test_merge_rank_top_n_truncation_warning(self) -> None:
        """#2: --top-n must warn on stderr and record total_before_truncation."""
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            input_path = tmp_path / "source.json"
            output_path = tmp_path / "ranked_all.json"
            records = [
                {
                    "id": f"id-{i}",
                    "source": "pubmed",
                    "title": f"Paper {i} EXAMPLE-GENE heart",
                    "abstract": "cardiac EXAMPLE-GENE",
                    "journal": "J",
                    "year": 2020 + i,
                    "doi": f"10.1/{i}",
                    "url": f"https://example.com/{i}",
                    "issns": [],
                    "authors": [],
                }
                for i in range(5)
            ]
            input_path.write_text(
                json.dumps({"source": "pubmed", "records": records}),
                encoding="utf-8",
            )
            stderr = io.StringIO()
            args = argparse.Namespace(
                inputs=[str(input_path)],
                output=str(output_path),
                csv=None,
                query_plan=None,
                keywords="EXAMPLE-GENE",
                top_n=3,
                baseline=None,
                citation_weight="none",
            )
            with contextlib.redirect_stderr(stderr), contextlib.redirect_stdout(io.StringIO()):
                ls.command_merge_rank(args)
            err = stderr.getvalue()
            self.assertIn("truncated 5 -> 3 (--top-n)", err)
            payload = json.loads(output_path.read_text(encoding="utf-8"))
            self.assertEqual(payload["total_before_truncation"], 5)
            self.assertEqual(payload["top_n"], 3)
            self.assertEqual(len(payload["records"]), 3)


class TestRenderReport(unittest.TestCase):
    """Snapshot test: report contains expected section headers."""

    def test_report_sections(self) -> None:
        ranked_data = ls.load_json(FIXTURES / "ranked_sample.json")
        with tempfile.NamedTemporaryFile(mode="w", suffix=".md", delete=False, encoding="utf-8") as tmp:
            tmp_path = tmp.name
        try:
            args = type("Args", (), {
                "ranked_json": str(FIXTURES / "ranked_sample.json"),
                "question": "EXAMPLE-GENE in cardiovascular disease",
                "top_n": 5,
                "output": tmp_path,
            })()
            ls.command_render_report(args)
            text = Path(tmp_path).read_text(encoding="utf-8")
            self.assertIn("# Literature search record", text)
            self.assertIn("## Question\nEXAMPLE-GENE in cardiovascular disease", text)
            self.assertIn("- Date: 2024-06-15", text)
            self.assertIn("| Rank | Title | Journal | Year | PMID | DOI | IF | JCR | CAS | Identity |", text)
            self.assertNotIn("| Priority |", text)
            self.assertIn("12345678", text)
            self.assertIn("10.1234/jcr.2023.001", text)
            self.assertIn("| 1 |", text)
            self.assertTrue(text.rstrip().endswith(ls.LIMITATIONS_PENDING))
            self.assertNotIn("科学问题回答", text)
            self.assertNotIn("证据概览", text)
        finally:
            Path(tmp_path).unlink(missing_ok=True)


class TestWorkbenchTlsImportHint(unittest.TestCase):
    """#3: bare python -I without sibling modules must point at uv run."""

    def test_import_error_mentions_uv_run(self) -> None:
        import shutil
        import subprocess

        with tempfile.TemporaryDirectory() as tmp:
            isolated = Path(tmp)
            # Copy only the entry script so sibling workbench_tls is missing.
            shutil.copy2(SCRIPT_DIR / "literature_search.py", isolated / "literature_search.py")
            result = subprocess.run(
                [sys.executable, "-I", str(isolated / "literature_search.py"), "--help"],
                cwd=str(isolated),
                capture_output=True,
                text=True,
                check=False,
            )
            combined = (result.stdout or "") + (result.stderr or "")
            self.assertNotEqual(result.returncode, 0)
            self.assertIn("uv run literature-research/scripts/literature_search.py", combined)
            self.assertIn("workbench_tls", combined)


class TestWriteCSVExtraFields(unittest.TestCase):
    """Test that write_csv supports extra_fields parameter."""

    def test_extra_fields(self) -> None:
        records = [
            {"rank": 1, "score": 10.0, "source": "pubmed", "year": 2023,
             "title": "Test", "journal": "J", "issns": [], "doi": "10.1/t",
             "url": "https://example.com", "score_reasons": ["test"],
             "custom_field": "hello"},
        ]
        with tempfile.NamedTemporaryFile(mode="w", suffix=".csv", delete=False, encoding="utf-8") as tmp:
            tmp_path = tmp.name
        try:
            ls.write_csv(
                tmp_path, records,
                extra_fields=[("custom_field", lambda r: r.get("custom_field", ""))],
            )
            text = Path(tmp_path).read_text(encoding="utf-8")
            self.assertIn("custom_field", text)
            self.assertIn("hello", text)
        finally:
            Path(tmp_path).unlink(missing_ok=True)


class TestS2PaperId(unittest.TestCase):
    def test_doi_record(self) -> None:
        record = {"doi": "10.1234/test", "source": "pubmed", "id": "12345"}
        self.assertEqual(ls.s2_paper_id(record), "DOI:10.1234/test")

    def test_arxiv_record(self) -> None:
        record = {"doi": "", "source": "arxiv", "id": "2301.01234v1"}
        self.assertEqual(ls.s2_paper_id(record), "ARXIV:2301.01234v1")

    def test_pubmed_no_doi(self) -> None:
        record = {"doi": "", "source": "pubmed", "id": "99999"}
        self.assertEqual(ls.s2_paper_id(record), "PMID:99999")

    def test_wos_no_id(self) -> None:
        record = {"doi": "", "source": "wos", "id": ""}
        self.assertIsNone(ls.s2_paper_id(record))


class TestEnrichCitationsEndToEnd(unittest.TestCase):
    """Test enrich-citations with mocked API responses (no real HTTP)."""

    def test_enrich_with_s2_mock(self) -> None:
        ranked_data = ls.load_json(FIXTURES / "ranked_sample.json")
        with tempfile.NamedTemporaryFile(mode="w", suffix=".json", delete=False, encoding="utf-8") as tmp:
            json.dump(ranked_data, tmp)
            input_path = tmp.name
        output_path = input_path + ".out.json"
        try:
            mock_s2_response = [
                {"citationCount": 50, "influentialCitationCount": 10, "referenceCount": 30,
                 "publicationTypes": ["JournalArticle"], "year": 2023,
                 "externalIds": {"DOI": "10.1234/jcr.2023.001"}},
                {"citationCount": 120, "influentialCitationCount": 25, "referenceCount": 45,
                 "publicationTypes": ["Review"], "year": 2022,
                 "externalIds": {"DOI": "10.1038/nm.2022.050"}},
                {"citationCount": 5, "influentialCitationCount": 0, "referenceCount": 15,
                 "publicationTypes": ["Preprint"], "year": 2023,
                 "externalIds": {"DOI": "10.1101/2023.01.01234"}},
            ]
            with patch.object(ls, "fetch_s2_batch", return_value={
                "DOI:10.1234/jcr.2023.001": mock_s2_response[0],
                "DOI:10.1038/nm.2022.050": mock_s2_response[1],
                "DOI:10.1101/2023.01.01234": mock_s2_response[2],
            }):
                args = type("Args", (), {
                    "ranked_json": input_path,
                    "output": output_path,
                    "provider": "semantic-scholar",
                    "s2_api_key": None,
                    "cache": None,
                    "csv": None,
                })()
                ls.command_enrich_citations(args)

            result = ls.load_json(output_path)
            records = result["records"]
            for rec in records:
                self.assertIsNotNone(rec.get("citation"))
                self.assertIn("citation_count", rec["citation"])
            self.assertEqual(result["citation_enrichment"]["s2_hits"], 3)
        finally:
            Path(input_path).unlink(missing_ok=True)
            Path(output_path).unlink(missing_ok=True)


class TestExtractConclusions(unittest.TestCase):
    """Test extract-conclusions scaffold and apply modes."""

    def test_scaffold_mode(self) -> None:
        ranked_data = ls.load_json(FIXTURES / "ranked_sample.json")
        with tempfile.NamedTemporaryFile(mode="w", suffix=".json", delete=False, encoding="utf-8") as tmp:
            json.dump(ranked_data, tmp)
            input_path = tmp.name
        output_path = input_path + ".scaffold.json"
        try:
            args = type("Args", (), {
                "ranked_json": input_path,
                "top_n": 5,
                "mode": "scaffold",
                "scaffold": None,
                "output": output_path,
                "csv": None,
            })()
            ls.command_extract_conclusions(args)
            scaffold = ls.load_json(output_path)
            self.assertEqual(scaffold["task"], "extract core conclusions")
            self.assertEqual(len(scaffold["items"]), 3)
            # All items should have null conclusion fields
            for item in scaffold["items"]:
                self.assertIsNone(item["core_conclusion"])
                self.assertIn("abstract", item)
        finally:
            Path(input_path).unlink(missing_ok=True)
            Path(output_path).unlink(missing_ok=True)

    def test_apply_mode(self) -> None:
        ranked_data = ls.load_json(FIXTURES / "ranked_sample.json")
        with tempfile.NamedTemporaryFile(mode="w", suffix=".json", delete=False, encoding="utf-8") as tmp:
            json.dump(ranked_data, tmp)
            input_path = tmp.name
        output_path = input_path + ".applied.json"
        # Create a filled scaffold
        scaffold_data = {
            "task": "extract core conclusions",
            "items": [
                {"rank": 1, "id": "12345678", "doi": "10.1234/jcr.2023.001",
                 "title": "EXAMPLE-GENE regulates cardiac function",
                 "abstract": "...",
                 "core_conclusion": "EXAMPLE-GENE is elevated in heart failure",
                 "method": "cohort", "confidence": "high"},
                {"rank": 2, "id": "2301.01234v1", "doi": "10.1101/2023.01.01234",
                 "title": "EXAMPLE-GENE as a biomarker",
                 "abstract": "...",
                 "core_conclusion": "EXAMPLE-GENE correlates with adverse cardiac events",
                 "method": "computational", "confidence": "medium"},
            ],
        }
        scaffold_path = input_path + ".filled.json"
        write_scaffold = lambda: Path(scaffold_path).write_text(json.dumps(scaffold_data), encoding="utf-8")
        try:
            write_scaffold()
            args = type("Args", (), {
                "ranked_json": input_path,
                "top_n": 5,
                "mode": "apply",
                "scaffold": scaffold_path,
                "output": output_path,
                "csv": None,
            })()
            ls.command_extract_conclusions(args)
            result = ls.load_json(output_path)
            records = result["records"]
            # First two should have conclusions
            rec1 = next(r for r in records if r.get("id") == "12345678")
            self.assertEqual(rec1["core_conclusion"], "EXAMPLE-GENE is elevated in heart failure")
            self.assertEqual(rec1["method"], "cohort")
            self.assertEqual(rec1["confidence"], "high")
            self.assertEqual(rec1["conclusion_source"], "abstract-level")
            # Third should have no conclusion (not in scaffold)
            rec3 = next(r for r in records if r.get("id") == "87654321")
            self.assertIsNone(rec3.get("core_conclusion"))
        finally:
            Path(input_path).unlink(missing_ok=True)
            Path(output_path).unlink(missing_ok=True)
            Path(scaffold_path).unlink(missing_ok=True)


class TestExpandQuery(unittest.TestCase):
    """Test expand-query scaffold and apply modes."""

    def test_scaffold_mode(self) -> None:
        plan = {
            "question": "检索过去五年EXAMPLE-GENE在心血管疾病中的作用",
            "core_terms": ["EXAMPLE-GENE"],
            "expanded_terms": [],
            "exclude_terms": [],
            "constraints": {"year_range": {"start_year": 2022, "end_year": 2026}},
        }
        with tempfile.NamedTemporaryFile(mode="w", suffix=".json", delete=False, encoding="utf-8") as tmp:
            json.dump(plan, tmp)
            plan_path = tmp.name
        output_path = plan_path + ".scaffold.json"
        try:
            args = type("Args", (), {
                "query_plan": plan_path,
                "mode": "scaffold",
                "scaffold": None,
                "output": output_path,
            })()
            ls.command_expand_query(args)
            scaffold = ls.load_json(output_path)
            self.assertEqual(scaffold["task"], "expand query terms")
            self.assertIn("EXAMPLE-GENE", scaffold["current_core_terms"])
            self.assertIn("expansion", scaffold)
            self.assertIn("instructions", scaffold)
        finally:
            Path(plan_path).unlink(missing_ok=True)
            Path(output_path).unlink(missing_ok=True)

    def test_apply_mode(self) -> None:
        plan = {
            "question": "EXAMPLE-GENE in cardiovascular disease",
            "core_terms": ["EXAMPLE-GENE"],
            "expanded_terms": [],
            "exclude_terms": [],
            "mesh_terms": [],
            "constraints": {"year_range": {"start_year": 2022, "end_year": 2026}},
            "pubmed_query": "(EXAMPLE-GENE)",
            "arxiv_query": "EXAMPLE-GENE",
            "wos_query": "TS=((EXAMPLE-GENE))",
        }
        with tempfile.NamedTemporaryFile(mode="w", suffix=".json", delete=False, encoding="utf-8") as tmp:
            json.dump(plan, tmp)
            plan_path = tmp.name
        output_path = plan_path + ".expanded.json"
        # Create filled scaffold
        scaffold_data = {
            "task": "expand query terms",
            "expansion": {
                "synonyms": ["Example-gene", "phosphatidylinositol-glycan-specific phospholipase D"],
                "mesh_terms": ["EXAMPLE-GENE protein, human", "Cardiovascular Diseases"],
                "related_diseases": ["heart failure", "myocardial infarction", "cardiomyopathy"],
                "exclusions": ["mouse"],
                "organism": "human",
                "study_types": ["clinical trial", "cohort"],
            },
        }
        scaffold_path = plan_path + ".filled.json"
        try:
            Path(scaffold_path).write_text(json.dumps(scaffold_data), encoding="utf-8")
            args = type("Args", (), {
                "query_plan": plan_path,
                "mode": "apply",
                "scaffold": scaffold_path,
                "output": output_path,
            })()
            ls.command_expand_query(args)
            result = ls.load_json(output_path)
            # Check expanded terms
            self.assertIn("EXAMPLE-GENE", result["expanded_terms"])
            self.assertIn("heart failure", result["expanded_terms"])
            self.assertIn("cardiomyopathy", result["expanded_terms"])
            # Check exclusions
            self.assertIn("mouse", result["exclude_terms"])
            # Check MeSH terms
            self.assertIn("Cardiovascular Diseases", result["mesh_terms"])
            # Check audit fields
            self.assertEqual(result["expansion_source"], "llm-assisted")
            self.assertIn("expansion_applied_at", result)
            # Check queries were regenerated
            self.assertIn("phosphatidylinositol-glycan-specific phospholipase D", result["pubmed_query"])
            self.assertIn("mouse", result["pubmed_query"])  # should appear as NOT
            self.assertIn("human", result["pubmed_query"])  # organism constraint
            self.assertNotIn("[MeSH", result["openalex_query"])
            self.assertNotIn("[dp]", result["openalex_query"])
            self.assertEqual(result["openalex_filters"]["publication_year"], "2022-2026")
        finally:
            Path(plan_path).unlink(missing_ok=True)
            Path(output_path).unlink(missing_ok=True)
            Path(scaffold_path).unlink(missing_ok=True)


class TestBuildPubMedQuery(unittest.TestCase):
    def test_basic_terms(self) -> None:
        result = ls._build_pubmed_query(["EXAMPLE-GENE", "heart failure"])
        self.assertEqual(result, "(EXAMPLE-GENE) AND (heart failure)")

    def test_with_mesh(self) -> None:
        result = ls._build_pubmed_query(["EXAMPLE-GENE"], mesh_terms=["Cardiovascular Diseases"])
        self.assertIn('"Cardiovascular Diseases"[MeSH Terms]', result)

    def test_with_organism(self) -> None:
        result = ls._build_pubmed_query(["EXAMPLE-GENE"], organism="human")
        self.assertIn('"human"[Organism]', result)

    def test_with_year_range(self) -> None:
        result = ls._build_pubmed_query(["EXAMPLE-GENE"], constraints={"year_range": {"start_year": 2022, "end_year": 2026}})
        self.assertIn('"2022:2026"[dp]', result)

    def test_with_exclusions(self) -> None:
        result = ls._build_pubmed_query(["EXAMPLE-GENE"], exclude_terms=["mouse"])
        self.assertIn('NOT "mouse"', result)


class TestReportWithConclusions(unittest.TestCase):
    """The search record stays a table even when abstracts were previously summarized."""

    def test_report_omits_agent_conclusions(self) -> None:
        ranked_data = ls.load_json(FIXTURES / "ranked_sample.json")
        for rec in ranked_data["records"]:
            rec["core_conclusion"] = "Test conclusion"
        with tempfile.NamedTemporaryFile(mode="w", suffix=".json", delete=False, encoding="utf-8") as tmp:
            json.dump(ranked_data, tmp)
            input_path = tmp.name
        output_path = input_path + ".md"
        try:
            args = type("Args", (), {
                "ranked_json": input_path,
                "question": "EXAMPLE-GENE cardiovascular",
                "top_n": 5,
                "output": output_path,
            })()
            ls.command_render_report(args)
            text = Path(output_path).read_text(encoding="utf-8")
            self.assertNotIn("核心结论", text)
            self.assertNotIn("Test conclusion", text)
            self.assertIn(ls.LIMITATIONS_PENDING, text)
        finally:
            Path(input_path).unlink(missing_ok=True)
            Path(output_path).unlink(missing_ok=True)


class TestJournalMetricsMatching(unittest.TestCase):
    def test_review_keeps_pubmed_eissn_records_with_q1_filter(self) -> None:
        with ls.DEFAULT_JOURNAL_METRICS.open(encoding="utf-8", newline="") as handle:
            rows = list(csv.DictReader(handle))
        by_abbr = {row["Abbreviation"]: row for row in rows}
        csv_issns = {row["ISSN"] for row in rows}
        examples = [
            ("CIRC-HEART FAIL", "1941-3297", "issn_l"),
            ("J AM COLL CARDIOL", "1558-3597", "iso"),
            ("EUR J HEART FAIL", "1879-0844", "title"),
            ("BASIC RES CARDIOL", "1435-1803", "medline"),
        ]
        root = ET.Element("PubmedArticleSet")
        expected = {}
        for i, (abbreviation, eissn, match_via) in enumerate(examples, start=1):
            row = by_abbr[abbreviation]
            self.assertNotIn(eissn, csv_issns)
            pmid = str(i)
            citation = ET.SubElement(ET.SubElement(root, "PubmedArticle"), "MedlineCitation")
            ET.SubElement(citation, "PMID").text = pmid
            article = ET.SubElement(citation, "Article")
            ET.SubElement(article, "ArticleTitle").text = f"A heart failure study {i}"
            journal = ET.SubElement(article, "Journal")
            ET.SubElement(journal, "ISSN", IssnType="Electronic").text = eissn
            info = ET.SubElement(citation, "MedlineJournalInfo")
            if match_via == "issn_l":
                self.assertEqual(row["ISSN"], "1941-3289")
                ET.SubElement(journal, "Title").text = "Circulation. Heart failure"
                ET.SubElement(info, "ISSNLinking").text = row["ISSN"]
            elif match_via == "iso":
                ET.SubElement(journal, "Title").text = "Journal of the American College of Cardiology"
                ET.SubElement(journal, "ISOAbbreviation").text = ". ".join(abbreviation.title().split()) + "."
            elif match_via == "medline":
                ET.SubElement(info, "MedlineTA").text = abbreviation.title()
            else:
                ET.SubElement(journal, "Title").text = row["Journal"].title()
            expected[pmid] = (row, "issn_l" if match_via == "issn_l" else "name")

        with tempfile.TemporaryDirectory() as output_dir, patch.object(
            ls, "pubmed_esearch_ids", return_value=(list(expected), len(expected))
        ), patch.object(ls, "request_text", return_value=ET.tostring(root, encoding="unicode")), patch.object(
            ls, "get_pubmed_api_key", return_value=None
        ), patch.object(ls, "get_openalex_api_key", return_value=None):
            args = ls.build_parser().parse_args([
                "review", "--question", "heart failure", "--limit", "30", "--top-n", "15",
                "--output", output_dir, "--no-verify", "--jcr-zones", "Q1", "--filter-journals",
            ])
            args.func(args)
            records = ls.load_json(Path(output_dir) / "ranked_all.json")["records"]

        self.assertEqual({record["pmid"] for record in records}, set(expected))
        for record in records:
            row, basis = expected[record["pmid"]]
            self.assertEqual(record["journal_metrics"]["match_basis"], basis)
            self.assertEqual(record["journal_metrics"]["journal"], row["Journal"])
            self.assertEqual(record["journal_metrics"]["jcr_zone"], "Q1")
            self.assertEqual(record["journal_metrics"]["impact_factor"], row["Impact Factor"])
            if basis == "issn_l":
                self.assertEqual(record["issns"], ["1941-3297", row["ISSN"]])

    def test_quality_filter_does_not_disambiguate_names(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            ranked, metrics, output = (Path(tmp) / name for name in ("ranked.json", "metrics.csv", "out.json"))
            ls.write_json(ranked, {"records": [
                {"id": "ambiguous", "journal": "Heart and Lung"},
                {"id": "unknown", "journal": "Heart and Lung Review"},
                {"id": "electronic", "journal": "Heart and Lung Review", "issns": ["3333-3333"]},
            ]})
            metrics.write_text(
                "Journal,Abbreviation,ISSN,EISSN,Impact Factor,JCR-zone\n"
                "Heart & Lung,HL,1111-1111,3333-3333,6,Q1\n"
                "Another Journal,Heart-and-Lung,2222-2222,,2,Q2\n",
                encoding="utf-8",
            )
            args = ls.build_parser().parse_args([
                "enrich-journal-metrics", "--ranked-json", str(ranked), "--journal-metrics", str(metrics),
                "--jcr-zones", "Q1", "--filter-to-matches", "--output", str(output),
            ])
            args.func(args)
            records = ls.load_json(output)["records"]
        self.assertEqual([record["id"] for record in records], ["electronic"])
        self.assertEqual(records[0]["journal_metrics"]["match_basis"], "issn")


class TestQuestionRetrieval(unittest.TestCase):
    def setUp(self) -> None:
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.output = Path(temporary.name) / "run"
        self.decomposition_path = Path(temporary.name) / "problem_decomposition.json"
        self.concepts = [
            {
                "id": "condition",
                "role": "disease",
                "label": "Hypertension",
                "terms": [{"kind": "mesh", "text": "Hypertension"}],
            },
            {
                "id": "exercise",
                "role": "intervention",
                "label": "Aerobic exercise",
                "terms": [
                    {"kind": "free_text", "text": "aerobic exercise"},
                    {"kind": "free_text", "text": "endurance train*"},
                ],
            },
            {
                "id": "outcome",
                "role": "outcome",
                "label": "Reduction in blood pressure",
                "terms": [{"kind": "free_text", "text": "blood pressure reduction"}],
            },
        ]
        ls.write_json(self.decomposition_path, {"concepts": self.concepts})
        self.args = [
            "review", "--question", "Does exercise lower blood pressure in adults with hypertension?",
            "--decomposition-json", str(self.decomposition_path), "--output", str(self.output),
            "--limit", "5", "--top-n", "5", "--no-journal-metrics", "--no-verify", "--no-priority-recommendations",
        ]
        self.requests: dict[str, dict[str, list[str]]] = {}
        mocks = contextlib.ExitStack()
        self.addCleanup(mocks.close)
        mocks.enter_context(patch.dict(os.environ, {}, clear=True))
        mocks.enter_context(patch.object(ls, "load_config", return_value={"openalex_api_key": "fixture"}))
        self.request = mocks.enter_context(patch.object(ls, "request_text", side_effect=self.fake_request))

    def fake_request(self, url: str, source: str, interval: float) -> str:
        self.requests[source] = parse_qs(urlsplit(url).query)
        if source == "pubmed":
            return '{"esearchresult": {"idlist": [], "count": "0"}}'
        if source == "openalex":
            return '{"meta": {"count": 0}, "results": []}'
        self.fail(f"Unexpected request source {source}")

    def test_decomposition_schema_accepts_concepts_and_normalizes_whitespace(self) -> None:
        concepts = deepcopy(self.concepts)
        concepts[1]["terms"][0]["text"] = " aerobic   exercise  "
        ls.write_json(self.decomposition_path, {"concepts": concepts})
        self.assertEqual(ls.load_problem_decomposition(self.decomposition_path), {"concepts": self.concepts})

    def test_decomposition_schema_rejects_invalid_concepts_and_terms(self) -> None:
        concept = self.concepts[0]
        cases = [
            (None, "non-empty concepts array"),
            ({"concepts": []}, "non-empty concepts array"),
            ({"concepts": ["disease"]}, r"concepts\[0\] must be an object"),
            ({"concepts": [{**concept, "id": "bad id"}]}, "lowercase letter"),
            ({"concepts": [concept, concept]}, "duplicate concept id"),
            ({"concepts": [{**concept, "role": " "}]}, r"\.role must be a non-empty string"),
            ({"concepts": [{**concept, "label": 1}]}, r"\.label must be a non-empty string"),
            ({"concepts": [{**concept, "terms": []}]}, "non-empty array"),
            ({"concepts": [{**concept, "terms": ["hypertension"]}]}, r"terms\[0\] must be an object"),
            ({"concepts": [{**concept, "terms": [{"kind": "typo", "text": "hypertension"}]}]}, r"\.kind must be"),
            ({"concepts": [{**concept, "terms": [{"kind": "mesh", "text": " "}]}]}, r"\.text must be"),
        ]
        for data, error in cases:
            with self.subTest(data=data):
                ls.write_json(self.decomposition_path, data)
                with self.assertRaisesRegex(ValueError, error):
                    ls.load_problem_decomposition(self.decomposition_path)

    def test_query_trace_preserves_quoted_terms_and_ignores_boolean_operators(self) -> None:
        terms = [{"kind": "free_text", "text": text} for text in ("糖尿病", "and", "heart and lung")]
        decomposition = {"concepts": [{**self.concepts[0], "terms": terms}]}
        query = '"糖尿病"[Title] AND "heart and lung"[Title/Abstract]'
        self.assertEqual(ls.trace_query_concepts("pubmed", query, decomposition), [
            {"concept_id": "condition", "matched_terms": terms},
        ])
        self.assertEqual(ls.trace_query_concepts("pubmed", '糖尿病 AND (heart AND lung)', decomposition), [
            {"concept_id": "condition", "matched_terms": terms[:1]},
        ])

    def test_review_records_exact_queries_and_renders_decomposition(self) -> None:
        pubmed = '(aerobic exercise[Title/Abstract]) AND Hypertension[MeSH Terms] AND "2020:2024"[dp]'
        openalex = '"ENDURANCE TRAIN*"[Title]'
        self.assertEqual(ls.main([*self.args, "--pubmed-query", pubmed, "--openalex-query", openalex]), 0)

        plan = ls.load_json(self.output / "search_plan.json")
        self.assertEqual(plan["problem_decomposition"], {"concepts": self.concepts})
        self.assertEqual(plan["pubmed_query"], pubmed)
        self.assertEqual(plan["openalex_query"], '"ENDURANCE TRAIN*"')
        self.assertEqual(self.requests["pubmed"]["term"], [plan["pubmed_query"]])
        self.assertEqual(self.requests["openalex"]["search.exact"], [plan["openalex_query"]])
        self.assertEqual(self.requests["openalex"]["filter"], ["publication_year:2020-2024"])
        self.assertEqual(plan["query_concepts"], {
            "pubmed": [
                {"concept_id": "condition", "matched_terms": self.concepts[0]["terms"]},
                {"concept_id": "exercise", "matched_terms": self.concepts[1]["terms"][:1]},
            ],
            "openalex": [{"concept_id": "exercise", "matched_terms": self.concepts[1]["terms"][1:]}],
        })
        self.assertEqual(ls.load_json(self.output / "ranked_all.json")["query_plan"], plan)
        report = (self.output / "report.md").read_text(encoding="utf-8")
        self.assertIn("## Problem decomposition", report)
        self.assertIn("**Hypertension** (disease, `condition`)", report)
        self.assertIn("`Hypertension` (MeSH)", report)
        self.assertIn("`blood pressure reduction` (free text)", report)
        self.assertIn("Concepts in the PubMed query — `condition`, `exercise`", report)
        self.assertIn("Concepts in the OpenAlex query — `exercise`", report)

    def test_review_validates_both_queries_before_retrieval(self) -> None:
        cases = [
            ([], "requires an explicit --pubmed-query"),
            (["--pubmed-query", "prehypertension"], "PubMed query does not match"),
            (["--pubmed-query", "exercise[hypertension]"], "PubMed query does not match"),
            (["--pubmed-query", "Hypertension", "--openalex-query", "cardiology"], "OpenAlex query does not match"),
        ]
        for options, error in cases:
            with self.subTest(options=options), contextlib.redirect_stderr(io.StringIO()) as stderr:
                self.assertEqual(ls.main([*self.args, *options]), 1)
                self.assertIn(error, stderr.getvalue())
                self.assertFalse(self.output.exists())
        ls.write_json(self.decomposition_path, {"concepts": []})
        with contextlib.redirect_stderr(io.StringIO()) as stderr:
            self.assertEqual(ls.main([*self.args, "--pubmed-query", "Hypertension"]), 1)
            self.assertIn("non-empty concepts array", stderr.getvalue())
        self.request.assert_not_called()
        self.assertFalse(self.output.exists())

    def test_review_records_only_enabled_queries(self) -> None:
        self.assertEqual(ls.main([*self.args, "--pubmed-query", "Hypertension", "--no-openalex"]), 0)
        plan = ls.load_json(self.output / "search_plan.json")
        self.assertEqual(list(plan["query_concepts"]), ["pubmed"])
        self.assertEqual(list(self.requests), ["pubmed"])

    def test_review_records_projected_query_when_openalex_request_fails(self) -> None:
        self.request.side_effect = [
            '{"esearchresult": {"idlist": [], "count": "0"}}',
            ls.RateLimitError("fixture OpenAlex rate limit"),
        ]
        pubmed = 'Hypertension[MeSH Terms] AND "aerobic exercise"[Title/Abstract]'
        with contextlib.redirect_stderr(io.StringIO()):
            self.assertEqual(ls.main([*self.args, "--pubmed-query", pubmed]), 0)
        plan = ls.load_json(self.output / "search_plan.json")
        self.assertEqual(plan["openalex_query"], 'Hypertension AND "aerobic exercise"')
        self.assertEqual(plan["query_concepts"]["openalex"], plan["query_concepts"]["pubmed"])
        self.assertEqual(plan["source_routing"]["enabled"], ["pubmed"])
        self.assertEqual(plan["source_routing"]["degraded"][0]["source"], "openalex")
        report = (self.output / "report.md").read_text(encoding="utf-8")
        self.assertIn("Concepts in the OpenAlex query (attempted)", report)


class TestWorkflowPlanning(unittest.TestCase):
    def test_review_runs_pubmed_only_and_enriches_default_journal_metrics(self) -> None:
        record = {
            "source": "pubmed",
            "id": "1",
            "title": "EXAMPLE-GENE evidence",
            "abstract": "Evidence abstract.",
            "authors": ["A Author"],
            "year": 2025,
            "doi": "10.1000/test",
            "url": "https://pubmed.ncbi.nlm.nih.gov/1/",
            "issns": [],
            "article_types": [],
            "mesh_terms": [],
        }

        def fake_pubmed(args: object) -> None:
            ls.write_json(args.output, {"source": "pubmed", "count": 1, "records": [record]})

        def fake_openalex(args: object) -> None:
            ls.write_json(args.output, {
                "source": "openalex",
                "query": args.query,
                "count": 0,
                "hit_count": 3,
                "api_key_configured": False,
                "records": [],
            })

        with tempfile.TemporaryDirectory() as output_dir, patch.object(
            ls, "command_search_pubmed", side_effect=fake_pubmed
        ), patch.object(
            ls, "command_search_openalex", side_effect=fake_openalex
        ) as openalex, patch.object(ls, "command_search_arxiv") as arxiv, patch.object(
            ls, "command_enrich_citations"
        ) as citations, patch.object(ls, "command_enrich_journal_metrics") as metrics:
            args = type("Args", (), {
                "question": "EXAMPLE-GENE cardiovascular disease",
                "pubmed_query": "EXAMPLE-GENE AND cardiovascular",
                "limit": 20,
                "top_n": 10,
                "output": output_dir,
                "api_key": None,
                "arxiv": False,
                "wos_export": None,
                "citation_provider": None,
                "s2_api_key": None,
                "citation_cache": None,
                "journal_metrics": None,
                "cas_zones": None,
                "jcr_zones": None,
                "if_min": None,
                "if_max": None,
                "filter_journals": False,
                "easyscholar": False,
                "easyscholar_api_key": None,
                "easyscholar_cache": None,
                "easyscholar_min_interval": 1.0,
                "no_openalex": False,
                "openalex_api_key": "test-openalex-key",
                "no_verify": True,
                "openalex_query": None,
            })()
            ls.command_review(args)
            self.assertEqual(
                {path.name for path in Path(output_dir).iterdir()},
                {"search_plan.json", "ranked_all.json", "ranked_all.csv", "report.md", "priority_recommendations.json"},
            )
            plan = ls.load_json(Path(output_dir) / "search_plan.json")
            self.assertEqual(plan["pubmed_query"], "EXAMPLE-GENE AND cardiovascular")
            self.assertEqual(plan["openalex_query"], "EXAMPLE-GENE AND cardiovascular")
            self.assertNotIn("problem_decomposition", plan)
            self.assertNotIn("query_concepts", plan)
            self.assertNotIn("## Problem decomposition", (Path(output_dir) / "report.md").read_text(encoding="utf-8"))
            self.assertEqual(plan["source_routing"]["enabled"], ["pubmed", "openalex"])
            openalex.assert_called_once()
            self.assertEqual(openalex.call_args.args[0].query, plan["openalex_query"])
            self.assertEqual(plan["limits"], {"per_source_retrieval": 20, "ranked_top_n": 10})
            source_summary = ls.load_json(Path(output_dir) / "ranked_all.json")["sources"][0]
            self.assertNotIn("path", source_summary)
            self.assertFalse(source_summary["intermediate_retained"])
            arxiv.assert_not_called()
            citations.assert_not_called()
            metrics.assert_called_once()
            self.assertTrue(plan["conditional_enrichment"]["journal_metrics_enabled"])
            self.assertEqual(plan["conditional_enrichment"]["journal_metrics_source"], "bundled-jcr-2025")

    def test_review_enables_optional_sources_and_enrichments_only_when_requested(self) -> None:
        def fake_source(source: str):
            def write(args: object) -> None:
                ls.write_json(args.output, {"source": source, "count": 0, "records": []})
            return write

        def pass_through(args: object) -> None:
            if args.ranked_json != args.output:
                ls.write_json(args.output, ls.load_json(args.ranked_json))

        with tempfile.TemporaryDirectory() as output_dir, tempfile.NamedTemporaryFile(
            suffix=".csv"
        ) as wos, tempfile.NamedTemporaryFile(suffix=".csv") as metrics_file, patch.object(
            ls, "command_search_pubmed", side_effect=fake_source("pubmed")
        ), patch.object(
            ls, "command_search_openalex", side_effect=fake_source("openalex")
        ), patch.object(ls, "command_search_arxiv", side_effect=fake_source("arxiv")) as arxiv, patch.object(
            ls, "command_import_wos_export", side_effect=fake_source("wos")
        ) as wos_import, patch.object(
            ls, "command_enrich_citations", side_effect=pass_through
        ) as citations, patch.object(
            ls, "command_enrich_journal_metrics", side_effect=pass_through
        ) as journal_metrics:
            args = type("Args", (), {
                "question": "AI biology",
                "pubmed_query": None,
                "limit": 5,
                "top_n": 5,
                "output": output_dir,
                "api_key": None,
                "arxiv": True,
                "wos_export": wos.name,
                "citation_provider": "crossref",
                "s2_api_key": None,
                "citation_cache": None,
                "journal_metrics": metrics_file.name,
                "cas_zones": None,
                "jcr_zones": ["Q1"],
                "if_min": None,
                "if_max": None,
                "filter_journals": True,
                "easyscholar": False,
                "easyscholar_api_key": None,
                "easyscholar_cache": None,
                "easyscholar_min_interval": 1.0,
                "no_openalex": False,
                "openalex_api_key": "test-openalex-key",
                "no_verify": True,
                "openalex_query": None,
            })()
            ls.command_review(args)
            arxiv.assert_called_once()
            wos_import.assert_called_once()
            citations.assert_called_once()
            journal_metrics.assert_called_once()
            plan = ls.load_json(Path(output_dir) / "search_plan.json")
            self.assertEqual(
                plan["source_routing"]["enabled"],
                ["pubmed", "openalex", "arxiv", "web-of-science-official-export"],
            )
            self.assertTrue(plan["openalex_query"])
            self.assertEqual(plan["conditional_enrichment"]["citation_provider"], "crossref")
            self.assertTrue(plan["journal_filters"]["filter_to_matches"])


    def test_review_skips_openalex_without_api_key(self) -> None:
        def pubmed(args: object) -> None:
            ls.write_json(args.output, {"source": "pubmed", "count": 0, "records": []})

        with tempfile.TemporaryDirectory() as output_dir, patch.object(
            ls, "command_search_pubmed", side_effect=pubmed
        ), patch.object(ls, "get_openalex_api_key", return_value=None), patch.object(
            ls, "command_search_openalex"
        ) as openalex, contextlib.redirect_stderr(io.StringIO()) as stderr:
            args = type("Args", (), {
                "question": "GPLD1",
                "pubmed_query": None,
                "limit": 5,
                "top_n": 5,
                "output": output_dir,
                "api_key": None,
                "arxiv": False,
                "wos_export": None,
                "citation_provider": None,
                "s2_api_key": None,
                "citation_cache": None,
                "journal_metrics": None,
                "no_journal_metrics": True,
                "cas_zones": None,
                "jcr_zones": None,
                "if_min": None,
                "if_max": None,
                "filter_journals": False,
                "easyscholar": False,
                "easyscholar_api_key": None,
                "easyscholar_cache": None,
                "easyscholar_min_interval": 1.0,
                "no_openalex": False,
                "no_verify": True,
                "openalex_query": None,
                "openalex_api_key": None,
            })()
            ls.command_review(args)
            openalex.assert_not_called()
            plan = ls.load_json(Path(output_dir) / "search_plan.json")
            self.assertEqual(plan["source_routing"]["enabled"], ["pubmed"])
            self.assertFalse(plan["openalex_api_key"])
            self.assertIn("OPENALEX_API_KEY", " ".join(plan["screening_notes"]))
            self.assertEqual(plan["sources_attempted"], ["pubmed", "openalex"])
            self.assertEqual(plan["sources_succeeded"], ["pubmed"])
            self.assertEqual(plan["sources_failed"], [{"source": "openalex", "reason": "no API key"}])
            self.assertIn("attempted=pubmed,openalex", stderr.getvalue())
            self.assertIn("failed=openalex (no API key)", stderr.getvalue())

    def test_review_falls_back_to_pubmed_when_openalex_is_rate_limited(self) -> None:
        def pubmed(args: object) -> None:
            ls.write_json(args.output, {"source": "pubmed", "count": 0, "records": []})

        def rate_limited(args: object) -> None:
            raise ls.RateLimitError("HTTP 429 rate limit from https://api.openalex.org/works")

        with tempfile.TemporaryDirectory() as output_dir, patch.object(
            ls, "command_search_pubmed", side_effect=pubmed
        ), patch.object(ls, "command_search_openalex", side_effect=rate_limited) as openalex, patch.object(
            ls, "command_merge_rank", wraps=ls.command_merge_rank
        ) as merge, contextlib.redirect_stderr(io.StringIO()) as stderr:
            args = type("Args", (), {
                "question": "GPLD1 doxorubicin cardiotoxicity",
                "pubmed_query": None,
                "limit": 5,
                "top_n": 5,
                "output": output_dir,
                "api_key": None,
                "arxiv": False,
                "wos_export": None,
                "citation_provider": None,
                "s2_api_key": None,
                "citation_cache": None,
                "journal_metrics": None,
                "no_journal_metrics": True,
                "cas_zones": None,
                "jcr_zones": None,
                "if_min": None,
                "if_max": None,
                "filter_journals": False,
                "easyscholar": False,
                "easyscholar_api_key": None,
                "easyscholar_cache": None,
                "easyscholar_min_interval": 1.0,
                "no_openalex": False,
                "openalex_api_key": "test-openalex-key",
                "no_verify": True,
                "openalex_query": None,
            })()
            ls.command_review(args)
            openalex.assert_called_once()
            self.assertEqual(len(merge.call_args.args[0].inputs), 1)
            self.assertTrue((Path(output_dir) / "report.md").exists())
            plan = ls.load_json(Path(output_dir) / "search_plan.json")
            self.assertEqual(plan["source_routing"]["enabled"], ["pubmed"])
            self.assertEqual(plan["source_routing"]["degraded"][0]["source"], "openalex")
            self.assertEqual(plan["sources_attempted"], ["pubmed", "openalex"])
            self.assertEqual(plan["sources_succeeded"], ["pubmed"])
            self.assertEqual(
                plan["sources_failed"],
                [{"source": "openalex", "reason": "rate limit (HTTP 429)"}],
            )
            self.assertIn("PubMed results only", stderr.getvalue())
            self.assertIn("failed=openalex (rate limit (HTTP 429))", stderr.getvalue())

    def test_review_rejects_journal_filters_when_default_metrics_are_disabled(self) -> None:
        with tempfile.TemporaryDirectory() as parent:
            output_dir = Path(parent) / "review"
            args = type("Args", (), {
                "question": "EXAMPLE-GENE",
                "pubmed_query": "EXAMPLE-GENE",
                "limit": 5,
                "top_n": 5,
                "output": str(output_dir),
                "api_key": None,
                "arxiv": False,
                "wos_export": None,
                "citation_provider": None,
                "s2_api_key": None,
                "citation_cache": None,
                "journal_metrics": None,
                "no_journal_metrics": True,
                "cas_zones": None,
                "jcr_zones": ["Q1"],
                "if_min": None,
                "if_max": None,
                "filter_journals": False,
                "easyscholar": False,
                "easyscholar_api_key": None,
                "easyscholar_cache": None,
                "easyscholar_min_interval": 1.0,
            })()
            with self.assertRaises(ValueError):
                ls.command_review(args)
            self.assertFalse(output_dir.exists())

    def test_review_runs_easyscholar_when_requested(self) -> None:
        record = {
            "source": "pubmed",
            "id": "1",
            "title": "EXAMPLE-GENE evidence",
            "abstract": "Evidence abstract.",
            "authors": ["A Author"],
            "year": 2025,
            "doi": "10.1000/test",
            "url": "https://pubmed.ncbi.nlm.nih.gov/1/",
            "issns": [],
            "article_types": [],
            "mesh_terms": [],
        }

        def fake_pubmed(args: object) -> None:
            ls.write_json(args.output, {"source": "pubmed", "count": 1, "records": [record]})

        with tempfile.TemporaryDirectory() as output_dir, patch.object(
            ls, "command_search_pubmed", side_effect=fake_pubmed
        ), patch.object(ls, "command_search_openalex") as openalex, patch.object(
            ls, "command_enrich_journal_metrics"
        ) as metrics, patch.object(
            ls, "command_enrich_easyscholar"
        ) as easyscholar:
            args = type("Args", (), {
                "question": "EXAMPLE-GENE cardiovascular disease",
                "pubmed_query": "EXAMPLE-GENE AND cardiovascular",
                "limit": 20,
                "top_n": 10,
                "output": output_dir,
                "api_key": None,
                "arxiv": False,
                "wos_export": None,
                "citation_provider": None,
                "s2_api_key": None,
                "citation_cache": None,
                "journal_metrics": None,
                "cas_zones": None,
                "jcr_zones": None,
                "if_min": None,
                "if_max": None,
                "filter_journals": False,
                "easyscholar": True,
                "easyscholar_api_key": "test-key",
                "easyscholar_cache": None,
                "easyscholar_min_interval": 1.0,
                "no_openalex": True,
                "no_verify": True,
                "openalex_query": None,
            })()
            ls.command_review(args)
            openalex.assert_not_called()
            metrics.assert_called_once()
            easyscholar.assert_called_once()
            plan = ls.load_json(Path(output_dir) / "search_plan.json")
            self.assertTrue(plan["conditional_enrichment"]["easyscholar_enabled"])
            self.assertTrue(plan["conditional_enrichment"]["easyscholar_api_key_configured"])

    def test_review_parser_defaults_to_bundled_metrics_and_allows_opt_out(self) -> None:
        parser = ls.build_parser()
        args = parser.parse_args([
            "review", "--question", "SNX", "--limit", "5", "--top-n", "5", "--output", "out",
        ])
        self.assertIsNone(args.journal_metrics)
        self.assertFalse(args.no_journal_metrics)
        self.assertFalse(args.no_openalex)
        self.assertIsNone(args.openalex_query)
        self.assertFalse(args.easyscholar)
        self.assertIsNone(args.easyscholar_api_key)
        self.assertIsNone(args.easyscholar_cache)
        self.assertEqual(args.easyscholar_min_interval, 1.0)
        self.assertEqual(str(ls.DEFAULT_JOURNAL_METRICS), str(ls.DEFAULT_JOURNAL_METRICS))

    def test_workflow_plan_pubmed_arxiv_uses_script_steps(self) -> None:
        with tempfile.NamedTemporaryFile(mode="w", suffix=".json", delete=False, encoding="utf-8") as tmp:
            output_path = tmp.name
        try:
            args = type("Args", (), {
                "question": "EXAMPLE-GENE in cardiovascular disease",
                "targets": "PubMed arXiv",
                "limit": 25,
                "top_n": 10,
                "journal_metrics": None,
                "cas_zones": None,
                "jcr_zones": None,
                "if_min": None,
                "if_max": None,
                "citation_weight": "none",
                "output": output_path,
            })()
            ls.command_workflow_plan(args)
            result = ls.load_json(output_path)
            step_ids = [step["id"] for step in result["steps"]]
            self.assertIn("search_pubmed", step_ids)
            self.assertIn("search_arxiv", step_ids)
            self.assertIn("merge_rank", step_ids)
            output_dir = Path(output_path).parent
            arxiv_step = next(step for step in result["steps"] if step["id"] == "search_arxiv")
            self.assertEqual(arxiv_step["writes"], [str(output_dir / "arxiv_raw.json")])
            self.assertIn(str(output_dir / "arxiv_raw.json"), result["file_policy"]["allowed_default_outputs"])
            self.assertIn("Do not create subagents for XML parsing", result["subagent_policy"])
            self.assertTrue(all(step.get("owner") != "subagent" for step in result["steps"]))
        finally:
            Path(output_path).unlink(missing_ok=True)

    def test_workflow_plan_enriches_ranked_json_before_inspection_and_render(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            output_path = Path(tmpdir) / "workflow.json"
            args = ls.build_parser().parse_args([
                "workflow-plan",
                "--question", "EXAMPLE-GENE cardiovascular disease",
                "--targets", "PubMed arXiv",
                "--limit", "10",
                "--top-n", "5",
                "--easyscholar",
                "--easyscholar-api-key", "must-not-enter-plan",
                "--easyscholar-cache", "easyscholar-cache.json",
                "--easyscholar-min-interval", "2.5",
                "--output", str(output_path),
            ])
            ls.command_workflow_plan(args)
            result = ls.load_json(output_path)
            step_ids = [step["id"] for step in result["steps"]]
            self.assertLess(step_ids.index("merge_rank"), step_ids.index("enrich_easyscholar"))
            self.assertLess(step_ids.index("enrich_easyscholar"), step_ids.index("inspect_ranked_evidence"))
            self.assertLess(step_ids.index("inspect_ranked_evidence"), step_ids.index("render_report"))
            enrich = next(step for step in result["steps"] if step["id"] == "enrich_easyscholar")
            ranked_json = str(Path(tmpdir) / "ranked_all.json")
            self.assertEqual(enrich["reads"], [ranked_json])
            self.assertEqual(enrich["writes"], [ranked_json])
            self.assertIn("easyscholar-cache.json", enrich["argv"])
            self.assertIn("2.5", enrich["argv"])
            serialized = json.dumps(result)
            self.assertNotIn("must-not-enter-plan", serialized)
            self.assertNotIn("--easyscholar-api-key", serialized)

    def test_pubmed_review_enriches_before_filter_and_filter_preserves_easyscholar(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            output_path = Path(tmpdir) / "pubmed-workflow.json"
            args = ls.build_parser().parse_args([
                "pubmed-review-workflow",
                "--question", "EXAMPLE-GENE cardiovascular disease",
                "--core-query", "EXAMPLE-GENE AND cardiovascular",
                "--limit", "10",
                "--top-n", "5",
                "--journal-metrics", "journal_metrics.csv",
                "--jcr-zones", "Q1",
                "--easyscholar",
                "--easyscholar-api-key", "must-not-enter-plan",
                "--easyscholar-cache", "easyscholar-cache.json",
                "--easyscholar-min-interval", "3.0",
                "--output", str(output_path),
            ])
            ls.command_pubmed_review_workflow(args)
            result = ls.load_json(output_path)
            step_ids = [step["id"] for step in result["steps"]]
            self.assertLess(step_ids.index("merge_rank"), step_ids.index("enrich_easyscholar"))
            self.assertLess(step_ids.index("enrich_easyscholar"), step_ids.index("local_journal_quality_filter"))
            self.assertLess(step_ids.index("local_journal_quality_filter"), step_ids.index("inspect_ranked_evidence"))
            local_filter = next(step for step in result["steps"] if step["id"] == "local_journal_quality_filter")
            ranked_json = str(Path(tmpdir) / "ranked_all.json")
            ranked_arg_index = local_filter["argv"].index("--ranked-json")
            self.assertEqual(local_filter["argv"][ranked_arg_index + 1], ranked_json)
            self.assertNotIn("must-not-enter-plan", json.dumps(result))

            ranked_path = Path(tmpdir) / "already-enriched.json"
            metrics_path = Path(tmpdir) / "metrics.csv"
            filtered_path = Path(tmpdir) / "filtered.json"
            ls.write_json(ranked_path, {"records": [{
                "title": "Matched",
                "issns": ["1234-5678"],
                "score": 1.0,
                "score_reasons": [],
                "easyscholar": {"official_rank": {"all": {"sci": "Q1"}}},
            }]})
            metrics_path.write_text(
                "Journal,Impact Factor,JCR-zone,ISSN,Rank\nGood Journal,7.2,Q1,1234-5678,1\n",
                encoding="utf-8",
            )
            filter_args = type("Args", (), {
                "ranked_json": str(ranked_path),
                "journal_metrics": str(metrics_path),
                "cas_zones": None,
                "jcr_zones": ["Q1"],
                "if_min": None,
                "if_max": None,
                "filter_to_matches": True,
                "output": str(filtered_path),
                "csv": None,
            })()
            ls.command_enrich_journal_metrics(filter_args)
            self.assertIn("easyscholar", ls.load_json(filtered_path)["records"][0])

    def test_workflow_plan_forwards_easyscholar_options_to_pubmed_subplan_without_secret(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            output_path = Path(tmpdir) / "workflow.json"
            parser = ls.build_parser()
            args = parser.parse_args([
                "workflow-plan",
                "--question", "EXAMPLE-GENE",
                "--targets", "PubMed",
                "--limit", "10",
                "--journal-metrics", "journal_metrics.csv",
                "--easyscholar",
                "--easyscholar-api-key", "must-not-enter-plan",
                "--easyscholar-cache", "easyscholar-cache.json",
                "--easyscholar-min-interval", "4.5",
                "--output", str(output_path),
            ])
            ls.command_workflow_plan(args)
            result = ls.load_json(output_path)
            subplan = next(step for step in result["steps"] if step["id"] == "pubmed_review_subplan")
            self.assertIn("--easyscholar", subplan["argv"])
            self.assertIn("--easyscholar-cache", subplan["argv"])
            self.assertIn("easyscholar-cache.json", subplan["argv"])
            self.assertIn("--easyscholar-min-interval", subplan["argv"])
            self.assertIn("4.5", subplan["argv"])
            serialized = json.dumps(result)
            self.assertNotIn("must-not-enter-plan", serialized)
            self.assertNotIn("--easyscholar-api-key", serialized)
            pubmed_args = parser.parse_args([
                "pubmed-review-workflow",
                "--question", "EXAMPLE-GENE",
                "--core-query", "EXAMPLE-GENE",
                "--limit", "10",
                "--output", str(Path(tmpdir) / "pubmed.json"),
            ])
            self.assertEqual(pubmed_args.easyscholar_min_interval, 1.0)

    def test_workflow_plan_rejects_quality_filters_without_metrics(self) -> None:
        args = type("Args", (), {
            "question": "EXAMPLE-GENE",
            "targets": "PubMed",
            "limit": 25,
            "top_n": 10,
            "journal_metrics": None,
            "cas_zones": ["1区"],
            "jcr_zones": None,
            "if_min": None,
            "if_max": None,
            "citation_weight": "none",
            "output": "unused.json",
        })()
        with self.assertRaises(ValueError):
            ls.command_workflow_plan(args)

    def test_pubmed_review_workflow_with_journal_filter(self) -> None:
        with tempfile.NamedTemporaryFile(mode="w", suffix=".json", delete=False, encoding="utf-8") as tmp:
            output_path = tmp.name
        try:
            args = type("Args", (), {
                "question": "EXAMPLE-GENE cardiovascular",
                "core_query": "(EXAMPLE-GENE) AND (cardiovascular disease)",
                "limit": 50,
                "top_n": 20,
                "journal_metrics": "journal_metrics.csv",
                "cas_zones": ["1区", "2区"],
                "jcr_zones": ["Q1"],
                "if_min": 5.0,
                "if_max": None,
                "citation_weight": "none",
                "output": output_path,
            })()
            ls.command_pubmed_review_workflow(args)
            result = ls.load_json(output_path)
            step_ids = [step["id"] for step in result["steps"]]
            self.assertNotIn("journal_filter_audit", step_ids)
            self.assertNotIn("review_journal_filter", step_ids)
            self.assertIn("local_journal_quality_filter", step_ids)
            self.assertIn("relevance_review", step_ids)
            self.assertNotIn("compose_second_pass_query", step_ids)
            self.assertNotIn("pubmed_second_pass_search", step_ids)
            create_plan = next(step for step in result["steps"] if step["id"] == "create_query_plan")
            core_search = next(step for step in result["steps"] if step["id"] == "pubmed_core_search")
            merge_rank = next(step for step in result["steps"] if step["id"] == "merge_rank")
            local_filter = next(step for step in result["steps"] if step["id"] == "local_journal_quality_filter")
            output_dir = Path(output_path).parent
            self.assertEqual(create_plan["writes"], [str(output_dir / "search_plan.json")])
            self.assertEqual(core_search["writes"], [str(output_dir / "pubmed_raw.json")])
            self.assertEqual(merge_rank["writes"], [str(output_dir / "ranked_all.json"), str(output_dir / "ranked_all.csv")])
            self.assertEqual(local_filter["writes"], [str(output_dir / "filtered_q1_if_gt5.json"), str(output_dir / "filtered_q1_if_gt5.csv")])
            self.assertIn("--filter-to-matches", local_filter["argv"])
            self.assertIn("--jcr-zones", local_filter["argv"])
            self.assertIn("--if-min", local_filter["argv"])
            self.assertTrue(result["journal_quality_filter_enabled"])
            render_report = next(step for step in result["steps"] if step["id"] == "render_report")
            relevance_review = next(step for step in result["steps"] if step["id"] == "relevance_review")
            self.assertEqual(render_report["writes"], [str(output_dir / "report.md")])
            self.assertIn("report.md is the search record", " ".join(render_report["notes"]))
            self.assertIn(str(output_dir / "report.md"), relevance_review["requires"])
            self.assertIn("canonical Markdown deliverable is report.md", result["agent_policy"])
            self.assertNotIn("web-access", result["agent_policy"])
            self.assertIn(str(output_dir / "filtered_q1_if_gt5.json"), result["file_policy"]["allowed_default_outputs"])
            forbidden = " ".join(result["file_policy"]["forbidden_default_outputs"])
            self.assertIn("filter_q1_if.py", forbidden)
            self.assertIn("*_metrics.json", forbidden)
            self.assertIn("<target>_*_records.json", forbidden)
            self.assertIn("ad hoc helper scripts", result["file_policy"]["policy"])
        finally:
            Path(output_path).unlink(missing_ok=True)

    def test_workflow_plan_with_journal_filter_uses_pubmed_review_workflow_name(self) -> None:
        with tempfile.NamedTemporaryFile(mode="w", suffix=".json", delete=False, encoding="utf-8") as tmp:
            output_path = tmp.name
        try:
            args = type("Args", (), {
                "question": "EXAMPLE-GENE",
                "targets": "PubMed",
                "limit": 25,
                "top_n": 10,
                "journal_metrics": "journal_metrics.csv",
                "cas_zones": None,
                "jcr_zones": ["Q1"],
                "if_min": 5.0,
                "if_max": None,
                "citation_weight": "none",
                "output": output_path,
            })()
            ls.command_workflow_plan(args)
            result = ls.load_json(output_path)
            output_dir = Path(output_path).parent
            subplan = next(step for step in result["steps"] if step["id"] == "pubmed_review_subplan")
            self.assertEqual(subplan["writes"], [str(output_dir / "pubmed_review_workflow.json")])
            self.assertIn(str(output_dir / "pubmed_review_workflow.json"), result["file_policy"]["allowed_default_outputs"])
        finally:
            Path(output_path).unlink(missing_ok=True)

    def test_enrich_journal_metrics_can_filter_to_quality_matches(self) -> None:
        with tempfile.NamedTemporaryFile(mode="w", suffix=".json", delete=False, encoding="utf-8") as ranked:
            json.dump(
                {
                    "records": [
                        {"title": "Q1 match", "issns": ["1234-5678"], "score": 2.0, "score_reasons": []},
                        {"title": "Low IF", "issns": ["2222-2222"], "score": 3.0, "score_reasons": []},
                        {"title": "No metrics", "issns": ["9999-9999"], "score": 4.0, "score_reasons": []},
                    ]
                },
                ranked,
            )
            ranked_path = ranked.name
        with tempfile.NamedTemporaryFile(mode="w", suffix=".csv", delete=False, encoding="utf-8") as metrics:
            metrics.write("Journal,Impact Factor,JCR-zone,ISSN,Rank\n")
            metrics.write("Good Journal,7.2,Q1,1234-5678,1\n")
            metrics.write("Low Journal,2.1,Q1,2222-2222,2\n")
            metrics_path = metrics.name
        output_path = ranked_path + ".enriched.json"
        try:
            args = type("Args", (), {
                "ranked_json": ranked_path,
                "journal_metrics": metrics_path,
                "cas_zones": None,
                "jcr_zones": ["Q1"],
                "if_min": 5.0,
                "if_max": None,
                "filter_to_matches": True,
                "output": output_path,
                "csv": None,
            })()
            ls.command_enrich_journal_metrics(args)
            result = ls.load_json(output_path)
            self.assertEqual([record["title"] for record in result["records"]], ["Q1 match"])
            self.assertEqual(result["records"][0]["journal_metrics"]["impact_factor"], "7.2")
            self.assertTrue(result["journal_metrics_filter"]["filter_to_matches"])
            self.assertEqual(result["journal_metrics_filter"]["matched_metric_journals"], 1)
        finally:
            Path(ranked_path).unlink(missing_ok=True)
            Path(metrics_path).unlink(missing_ok=True)
            Path(output_path).unlink(missing_ok=True)

    def test_compose_pubmed_query_falls_back_to_issn_query(self) -> None:
        with tempfile.NamedTemporaryFile(mode="w", suffix=".json", delete=False, encoding="utf-8") as tmp:
            json.dump({"pubmed_combined_query": "", "pubmed_issn_query": '("1234-5678"[ISSN])'}, tmp)
            filter_path = tmp.name
        output_path = filter_path + ".query.json"
        try:
            args = type("Args", (), {
                "core_query": "(EXAMPLE-GENE)",
                "filter_json": filter_path,
                "filter_field": "pubmed_combined_query",
                "output": output_path,
                "markdown": None,
            })()
            ls.command_compose_pubmed_query(args)
            result = ls.load_json(output_path)
            self.assertEqual(result["pubmed_query"], '((EXAMPLE-GENE)) AND (("1234-5678"[ISSN]))')
        finally:
            Path(filter_path).unlink(missing_ok=True)
            Path(output_path).unlink(missing_ok=True)

    def test_resolve_pubmed_query_from_json(self) -> None:
        with tempfile.NamedTemporaryFile(mode="w", suffix=".json", delete=False, encoding="utf-8") as tmp:
            json.dump({"pubmed_query": "(EXAMPLE-GENE)"}, tmp)
            query_path = tmp.name
        try:
            args = type("Args", (), {"query": None, "query_json": query_path, "query_field": "pubmed_query"})()
            self.assertEqual(ls.resolve_pubmed_query(args), "(EXAMPLE-GENE)")
        finally:
            Path(query_path).unlink(missing_ok=True)


class TestNormalizeJournalName(unittest.TestCase):
    def test_strips_leading_articles(self) -> None:
        self.assertEqual(ls.normalize_journal_name("The Lancet"), "lancet")
        self.assertEqual(ls.normalize_journal_name("Journal of the American College of Cardiology"), "american college of cardiology")
        self.assertEqual(ls.normalize_journal_name("Annals of Internal Medicine"), "internal medicine")

    def test_removes_punctuation(self) -> None:
        self.assertEqual(ls.normalize_journal_name("Nature Medicine (London)"), "nature medicine london")
        self.assertEqual(ls.normalize_journal_name("Cell, 2023"), "cell 2023")

    def test_preserves_cjk(self) -> None:
        self.assertEqual(ls.normalize_journal_name("中华医学杂志"), "中华医学杂志")


class TestParseEasyscholarCustomRank(unittest.TestCase):
    def test_parses_rank_strings(self) -> None:
        custom_rank = {
            "rankInfo": [
                {"uuid": "1614986460329492480", "abbName": "DUFE", "oneRankText": "TOP", "twoRankText": "A", "threeRankText": "B"},
            ],
            "rank": ["1614986460329492480&&&3"],
        }
        result = ls.parse_easyscholar_custom_rank(custom_rank)
        self.assertEqual(len(result), 1)
        self.assertEqual(result[0]["dataset"], "DUFE")
        self.assertEqual(result[0]["rank"], "B")
        self.assertEqual(result[0]["rank_index"], 3)

    def test_wraps_single_dict(self) -> None:
        custom_rank = {
            "rankInfo": {"uuid": "abc", "abbName": "X", "oneRankText": "A"},
            "rank": "abc&&&1",
        }
        result = ls.parse_easyscholar_custom_rank(custom_rank)
        self.assertEqual(len(result), 1)
        self.assertEqual(result[0]["rank"], "A")

    def test_returns_empty_for_none(self) -> None:
        self.assertEqual(ls.parse_easyscholar_custom_rank(None), [])


class TestParseEasyscholarOfficialRank(unittest.TestCase):
    def test_extracts_non_empty_fields(self) -> None:
        official_rank = {
            "all": {"sci": "1区", "ssci": "", "swufe": "A"},
            "select": {"cufe": "AA"},
        }
        result = ls.parse_easyscholar_official_rank(official_rank)
        self.assertEqual(result["all"]["sci"], "1区")
        self.assertNotIn("ssci", result["all"])
        self.assertEqual(result["select"]["cufe"], "AA")

    def test_returns_empty_for_none(self) -> None:
        self.assertEqual(ls.parse_easyscholar_official_rank(None), {})


class TestEasyscholarCache(unittest.TestCase):
    def test_round_trip(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            path = Path(tmpdir) / "cache.json"
            cache = {"version": 1, "created_at": "2026-07-14", "entries": {"lancet": {"publication_name": "Lancet"}}}
            ls.save_easyscholar_cache(path, cache)
            loaded = ls.load_easyscholar_cache(path)
            self.assertEqual(loaded["entries"]["lancet"]["publication_name"], "Lancet")

    def test_missing_cache_returns_fresh(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            path = Path(tmpdir) / "missing.json"
            loaded = ls.load_easyscholar_cache(path)
            self.assertEqual(loaded["version"], 1)
            self.assertEqual(loaded["entries"], {})


class TestGetEasyscholarApiKey(unittest.TestCase):
    def test_arg_takes_precedence(self) -> None:
        args = type("Args", (), {"easyscholar_api_key": "arg-key"})()
        with patch.dict(os.environ, {"EASYSCHOLAR_SECRET_KEY": "env-key"}):
            self.assertEqual(ls.get_easyscholar_api_key(args), "arg-key")

    def test_env_fallback(self) -> None:
        args = type("Args", (), {"easyscholar_api_key": None})()
        with patch.dict(os.environ, {"EASYSCHOLAR_SECRET_KEY": "env-key"}):
            self.assertEqual(ls.get_easyscholar_api_key(args), "env-key")

    def test_config_fallback(self) -> None:
        args = type("Args", (), {"easyscholar_api_key": None})()
        with patch.object(ls, "load_config", return_value={"easyscholar_secret_key": "config-key"}):
            self.assertEqual(ls.get_easyscholar_api_key(args), "config-key")


class TestConfigSetKeys(unittest.TestCase):
    """Test config --set-* options write keys without exposing them."""

    def test_set_easyscholar_key(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            config_path = Path(tmpdir) / "academic-research.json"
            with patch.object(ls, "CONFIG_PATH", config_path):
                args = type("Args", (), {
                    "init": False,
                    "show": False,
                    "set_pubmed_api_key": None,
                    "set_s2_api_key": None,
                    "set_easyscholar_key": "my-secret-key",
                })()
                ls.command_config(args)
                config = ls.load_config(config_path)
                self.assertEqual(config["easyscholar_secret_key"], "my-secret-key")

    def test_set_key_overwrites_existing(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            config_path = Path(tmpdir) / "academic-research.json"
            ls.write_json(config_path, {"easyscholar_secret_key": "old-key", "pubmed_api_key": "pubmed-old"})
            with patch.object(ls, "CONFIG_PATH", config_path):
                args = type("Args", (), {
                    "init": False,
                    "show": False,
                    "set_pubmed_api_key": "pubmed-new",
                    "set_s2_api_key": None,
                    "set_easyscholar_key": None,
                })()
                ls.command_config(args)
                config = ls.load_config(config_path)
                self.assertEqual(config["pubmed_api_key"], "pubmed-new")
                self.assertEqual(config["easyscholar_secret_key"], "old-key")

    def test_empty_key_deletes_entry(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            config_path = Path(tmpdir) / "academic-research.json"
            ls.write_json(config_path, {"easyscholar_secret_key": "old-key"})
            with patch.object(ls, "CONFIG_PATH", config_path):
                args = type("Args", (), {
                    "init": False,
                    "show": False,
                    "set_pubmed_api_key": None,
                    "set_s2_api_key": None,
                    "set_easyscholar_key": "",
                })()
                ls.command_config(args)
                config = ls.load_config(config_path)
                self.assertNotIn("easyscholar_secret_key", config)


class TestPlatformPrivatePaths(unittest.TestCase):
    def test_windows_paths_use_local_app_data(self) -> None:
        home = Path("C:/Users/Alice")
        env = {"LOCALAPPDATA": "C:/Users/Alice/AppData/Local"}
        self.assertEqual(
            ls.default_config_path("win32", env, home),
            Path("C:/Users/Alice/AppData/Local/ai4s-literature-workbench/academic-research.json"),
        )
        self.assertEqual(
            ls.default_easyscholar_cache_path("win32", env, home),
            Path("C:/Users/Alice/AppData/Local/ai4s-literature-workbench/cache/easyscholar_journal_ranks.json"),
        )
        self.assertIn(
            Path("C:/Users/Alice/AppData/Local/frank-ai4s/academic-research.json"),
            ls.legacy_config_paths("win32", env, home),
        )

    def test_windows_paths_fall_back_to_home(self) -> None:
        home = Path("C:/Users/Alice")
        self.assertEqual(
            ls.default_config_path("win32", {}, home),
            home / "AppData" / "Local" / "ai4s-literature-workbench" / "academic-research.json",
        )

    def test_posix_paths_live_under_the_workbench_directory(self) -> None:
        home = Path("/home/alice")
        self.assertEqual(
            ls.default_config_path("linux", {}, home),
            home / ".config" / "ai4s-literature-workbench" / "academic-research.json",
        )
        self.assertEqual(
            ls.legacy_config_paths("linux", {}, home),
            [home / ".config" / "frank-ai4s" / "academic-research.json"],
        )
        self.assertEqual(
            ls.default_config_path("darwin", {}, home),
            home / "Library" / "Application Support" / "ai4s-literature-workbench" / "academic-research.json",
        )
        self.assertEqual(
            ls.default_config_path("linux", {"XDG_CONFIG_HOME": "/srv/config"}, home),
            Path("/srv/config/ai4s-literature-workbench/academic-research.json"),
        )

    def test_legacy_config_and_env_var_still_resolve_the_key(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            home = Path(tmpdir)
            legacy = home / ".config" / "frank-ai4s" / "academic-research.json"
            legacy.parent.mkdir(parents=True)
            legacy.write_text(json.dumps({"easyscholar_secret_key": "legacy-key", "pubmed_api_key": "pubmed-legacy"}), encoding="utf-8")
            current = home / ".config" / "ai4s-literature-workbench" / "academic-research.json"
            with patch.object(ls, "CONFIG_PATH", current), patch.object(ls, "legacy_config_paths", return_value=[legacy]):
                self.assertEqual(ls.load_config()["easyscholar_secret_key"], "legacy-key")
                current.parent.mkdir(parents=True)
                current.write_text(json.dumps({"easyscholar_secret_key": "new-key"}), encoding="utf-8")
                self.assertEqual(ls.load_config()["easyscholar_secret_key"], "new-key")
            args = type("Args", (), {"easyscholar_api_key": None})()
            with patch.dict(os.environ, {"EASYSCHOLAR_SECRET_KEY": "env-key"}):
                self.assertEqual(ls.get_easyscholar_api_key(args), "env-key")


class TestEnrichEasyscholarEndToEnd(unittest.TestCase):
    """Test enrich-easyscholar with mocked API responses (no real HTTP)."""

    def test_enrich_attaches_rank_data(self) -> None:
        ranked_data = {
            "records": [
                {"source": "pubmed", "id": "1", "title": "T1", "journal": "Nature Medicine", "year": 2023, "score": 5.0, "score_reasons": []},
                {"source": "pubmed", "id": "2", "title": "T2", "journal": "Unknown Journal", "year": 2023, "score": 4.0, "score_reasons": []},
            ]
        }
        with tempfile.TemporaryDirectory() as tmpdir:
            input_path = Path(tmpdir) / "ranked.json"
            output_path = Path(tmpdir) / "out.json"
            cache_path = Path(tmpdir) / "cache.json"
            ls.write_json(input_path, ranked_data)

            def fake_fetch(publication_name: str, api_key: str | None, min_interval: float = 1.0) -> dict[str, Any] | None:
                if publication_name == "NATURE MEDICINE":
                    return {
                        "publication_name": "NATURE MEDICINE",
                        "official_rank": {"all": {"sci": "1区"}, "select": {}},
                        "custom_rank": [],
                        "fetched_at": "2026-07-14T10:00:00",
                    }
                return None

            with patch.object(ls, "fetch_easyscholar_rank", side_effect=fake_fetch):
                args = type("Args", (), {
                    "ranked_json": str(input_path),
                    "output": str(output_path),
                    "easyscholar_api_key": "test-key",
                    "cache": str(cache_path),
                    "min_interval": 1.0,
                    "csv": None,
                })()
                ls.command_enrich_easyscholar(args)

            result = ls.load_json(output_path)
            records = result["records"]
            self.assertIn("easyscholar", records[0])
            self.assertEqual(records[0]["easyscholar"]["official_rank"]["all"]["sci"], "1区")
            self.assertNotIn("easyscholar", records[1])
            self.assertEqual(result["easyscholar_enrichment"]["matched"], 1)
            self.assertEqual(result["easyscholar_enrichment"]["unmatched"], 1)
            self.assertEqual(result["easyscholar_enrichment"]["api_calls"], 2)

            # Cache should contain the successful lookup.
            cache = ls.load_easyscholar_cache(cache_path)
            self.assertIn("nature medicine", cache["entries"])

    def test_enrich_uses_cache(self) -> None:
        ranked_data = {
            "records": [
                {"source": "pubmed", "id": "1", "title": "T1", "journal": "Nature Medicine", "year": 2023, "score": 5.0, "score_reasons": []},
            ]
        }
        with tempfile.TemporaryDirectory() as tmpdir:
            input_path = Path(tmpdir) / "ranked.json"
            output_path = Path(tmpdir) / "out.json"
            cache_path = Path(tmpdir) / "cache.json"
            ls.write_json(input_path, ranked_data)
            ls.save_easyscholar_cache(
                cache_path,
                {
                    "version": 1,
                    "created_at": "2026-07-14",
                    "entries": {
                        "nature medicine": {
                            "publication_name": "Nature Medicine",
                            "official_rank": {"all": {"sci": "1区"}},
                            "custom_rank": [],
                            "fetched_at": "2026-07-14T09:00:00",
                        }
                    },
                },
            )

            with patch.object(ls, "fetch_easyscholar_rank") as mock_fetch:
                args = type("Args", (), {
                    "ranked_json": str(input_path),
                    "output": str(output_path),
                    "easyscholar_api_key": "test-key",
                    "cache": str(cache_path),
                    "min_interval": 1.0,
                    "csv": None,
                })()
                ls.command_enrich_easyscholar(args)
                mock_fetch.assert_not_called()

            result = ls.load_json(output_path)
            self.assertEqual(result["easyscholar_enrichment"]["cache_hits"], 1)
            self.assertEqual(result["easyscholar_enrichment"]["api_calls"], 0)
            self.assertEqual(result["records"][0]["easyscholar"]["official_rank"]["all"]["sci"], "1区")

    def test_selection_queries_only_selected_journals_and_skips_preprints(self) -> None:
        ranked_data = {"records": [
            {"source": "pubmed", "id": "1", "doi": "10.1/selected", "title": "Selected", "journal": "Selected Journal", "article_types": ["Journal Article"]},
            {"source": "pubmed", "id": "2", "doi": "10.1/unselected", "title": "Unselected", "journal": "Unselected Journal", "article_types": ["Journal Article"]},
            {"source": "arxiv", "id": "3", "doi": "10.1/preprint", "title": "Preprint", "journal": "bioRxiv", "article_types": ["Preprint"]},
        ]}
        with tempfile.TemporaryDirectory() as tmpdir:
            input_path = Path(tmpdir) / "ranked.json"
            selection_path = Path(tmpdir) / "selection.json"
            output_path = Path(tmpdir) / "out.json"
            ls.write_json(input_path, ranked_data)
            ls.write_json(selection_path, {"schema_version": "1.0", "evidence_ids": ["doi:10.1/selected", "doi:10.1/preprint"]})
            with patch.object(ls, "fetch_easyscholar_rank", return_value={
                "publication_name": "Selected Journal", "official_rank": {"all": {"sciif": "5.2"}},
                "custom_rank": [], "fetched_at": "2026-07-17T00:00:00Z",
            }) as fetch:
                ls.command_enrich_easyscholar(type("Args", (), {
                    "ranked_json": str(input_path), "selection_json": str(selection_path),
                    "output": str(output_path), "easyscholar_api_key": "test-key",
                    "cache": str(Path(tmpdir) / "cache.json"), "min_interval": 1.0, "csv": None,
                })())
            fetch.assert_called_once_with("Selected Journal", "test-key", min_interval=1.0)
            result = ls.load_json(output_path)
            self.assertIn("easyscholar", result["records"][0])
            self.assertNotIn("easyscholar", result["records"][1])
            self.assertNotIn("easyscholar", result["records"][2])
            self.assertEqual(result["easyscholar_enrichment"]["selected"], 2)
            self.assertEqual(result["easyscholar_enrichment"]["preprints_skipped"], 1)
            self.assertEqual(result["easyscholar_enrichment"]["journal_records"], 1)


class TestEnrichEasyscholarErrorHandling(unittest.TestCase):
    def test_api_error_does_not_crash(self) -> None:
        ranked_data = {
            "records": [
                {"source": "pubmed", "id": "1", "title": "T1", "journal": "Nature Medicine", "year": 2023, "score": 5.0, "score_reasons": []},
            ]
        }
        with tempfile.TemporaryDirectory() as tmpdir:
            input_path = Path(tmpdir) / "ranked.json"
            output_path = Path(tmpdir) / "out.json"
            cache_path = Path(tmpdir) / "cache.json"
            ls.write_json(input_path, ranked_data)

            with patch.object(ls, "fetch_easyscholar_rank", return_value=None):
                args = type("Args", (), {
                    "ranked_json": str(input_path),
                    "output": str(output_path),
                    "easyscholar_api_key": "test-key",
                    "cache": str(cache_path),
                    "min_interval": 1.0,
                    "csv": None,
                })()
                ls.command_enrich_easyscholar(args)

            result = ls.load_json(output_path)
            self.assertEqual(result["easyscholar_enrichment"]["matched"], 0)
            self.assertEqual(result["easyscholar_enrichment"]["unmatched"], 1)
            self.assertNotIn("easyscholar", result["records"][0])

    def test_missing_api_key_reports_unavailable_and_preserves_evidence(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            input_path = Path(tmpdir) / "ranked.json"
            output_path = Path(tmpdir) / "out.json"
            ls.write_json(input_path, {"records": [{"source": "pubmed", "id": "1", "title": "T1", "journal": "Nature Medicine"}]})
            args = type("Args", (), {
                "ranked_json": str(input_path), "output": str(output_path),
                "easyscholar_api_key": None, "cache": None, "min_interval": 1.0, "csv": None,
            })()
            with patch.object(ls, "get_easyscholar_api_key", return_value=None):
                ls.command_enrich_easyscholar(args)
            result = ls.load_json(output_path)
            self.assertEqual(result["easyscholar_enrichment"]["status"], "unavailable")
            self.assertEqual(result["easyscholar_enrichment"]["reason"], "api-key-not-configured")
            self.assertNotIn("easyscholar", result["records"][0])


class TestSecretRedaction(unittest.TestCase):
    def test_sanitize_url_removes_pubmed_and_easyscholar_keys(self) -> None:
        sanitized = ls.sanitize_url(
            "https://example.test/api?publicationName=Nature&secretKey=easy-secret&api_key=pubmed-secret"
        )
        self.assertIn("publicationName=Nature", sanitized)
        self.assertNotIn("easy-secret", sanitized)
        self.assertNotIn("pubmed-secret", sanitized)
        self.assertNotIn("secretKey", sanitized)
        self.assertNotIn("api_key", sanitized)

    def test_sanitize_url_removes_mailto(self) -> None:
        sanitized = ls.sanitize_url("https://api.openalex.org/works?search=gene&mailto=polite@example.org&api_key=SECRET")
        self.assertIn("search=gene", sanitized)
        self.assertNotIn("polite@example.org", sanitized)
        self.assertNotIn("mailto", sanitized)
        self.assertNotIn("SECRET", sanitized)
        self.assertNotIn("api_key=", sanitized)

    def test_default_help_hides_credential_arguments_and_hidden_provider(self) -> None:
        parser = ls.build_parser()
        subparsers = next(
            action for action in parser._actions if hasattr(action, "choices") and action.choices
        )
        for command in ("config", "review", "enrich-citations", "enrich-easyscholar"):
            help_text = subparsers.choices[command].format_help()
            self.assertNotIn("Semantic Scholar", help_text)
            self.assertNotIn("semantic-scholar", help_text)
            self.assertNotIn("--set-pubmed-api-key", help_text)
            self.assertNotIn("--set-easyscholar-key", help_text)
            self.assertNotIn("--s2-api-key", help_text)
            self.assertNotIn("--api-key", help_text)
            self.assertNotIn("--easyscholar-api-key", help_text)


class TestOpenAlexRetrieval(unittest.TestCase):
    """Recorded OpenAlex fixtures. These tests do not open a network connection."""

    def test_query_strips_pubmed_field_tags_and_keeps_boolean_text(self) -> None:
        pubmed = '(EXAMPLE-GENE[Title]) AND ("heart failure"[MeSH Terms]) AND "2020:2024"[dp]'
        self.assertEqual(
            ls.openalex_query_from_pubmed(pubmed),
            '(EXAMPLE-GENE) AND ("heart failure")',
        )
        self.assertEqual(ls.publication_year_filter(pubmed), "2020-2024")

    def test_search_uses_fixture_and_api_key_without_storing_the_key(self) -> None:
        captured: dict[str, object] = {}

        def fake_request(url: str, rate_name: str, min_interval: float, retries: int = 3) -> str:
            captured["url"] = url
            captured["rate"] = rate_name
            captured["interval"] = min_interval
            return (FIXTURES / "openalex_sample.json").read_text(encoding="utf-8")

        with tempfile.TemporaryDirectory() as tmpdir, patch.object(
            ls.urllib.request, "urlopen", side_effect=AssertionError("live network")
        ), patch.object(ls, "request_text", side_effect=fake_request):
            output_path = Path(tmpdir) / "openalex.json"
            ls.command_search_openalex(type("Args", (), {
                "query": '(EXAMPLE-GENE) AND ("heart failure")',
                "limit": 25,
                "publication_year": "2020-2024",
                "output": str(output_path),
                "openalex_api_key": "test-openalex-key",
            })())
            payload = ls.load_json(output_path)
        query = ls.urllib.parse.parse_qs(ls.urllib.parse.urlsplit(str(captured["url"])).query)
        self.assertEqual(query["search"], ['(EXAMPLE-GENE) AND ("heart failure")'])
        self.assertEqual(query["filter"], ["publication_year:2020-2024"])
        self.assertEqual(query["api_key"], ["test-openalex-key"])
        self.assertNotIn("mailto", query)
        self.assertEqual(captured["rate"], "openalex")
        self.assertLess(float(captured["interval"]), 1)
        self.assertEqual(payload["query"], '(EXAMPLE-GENE) AND ("heart failure")')
        self.assertEqual(payload["hit_count"], 2)
        self.assertTrue(payload["api_key_configured"])
        self.assertNotIn("test-openalex-key", json.dumps(payload))
        first = payload["records"][0]
        self.assertEqual(first["source"], "openalex")
        self.assertEqual(first["id"], "W1001")
        self.assertEqual(first["doi"], "10.1234/jcr.2023.001")
        self.assertEqual(first["pmid"], "12345678")
        self.assertEqual(first["abstract"], "EXAMPLE-GENE regulates cardiac function")
        self.assertEqual(first["issns"], ["1234-5678"])
        self.assertEqual(first["journal"], "Journal of Cardiovascular Research")

    def test_search_works_without_a_contact_email(self) -> None:
        captured: dict[str, str] = {}

        def fake_request(url: str, rate_name: str, min_interval: float, retries: int = 3) -> str:
            captured["url"] = url
            captured["interval"] = str(min_interval)
            return (FIXTURES / "openalex_sample.json").read_text(encoding="utf-8")

        with tempfile.TemporaryDirectory() as tmpdir, patch.object(
            ls, "request_text", side_effect=fake_request
        ), patch.object(ls, "get_openalex_api_key", return_value=None):
            output_path = Path(tmpdir) / "openalex.json"
            ls.command_search_openalex(type("Args", (), {
                "query": "EXAMPLE-GENE",
                "limit": 5,
                "publication_year": None,
                "output": str(output_path),
                "openalex_api_key": None,
            })())
            payload = ls.load_json(output_path)
        self.assertNotIn("api_key", captured["url"])
        self.assertNotIn("mailto", captured["url"])
        self.assertGreaterEqual(float(captured["interval"]), 1)
        self.assertFalse(payload["api_key_configured"])
        self.assertEqual(payload["filters"], {})

    def test_merge_dedupes_doi_and_pmid_and_keeps_journal_match(self) -> None:
        works = [ls.parse_openalex_work(work) for work in ls.load_json(FIXTURES / "openalex_sample.json")["results"]]
        pubmed_same_doi = {
            "source": "pubmed",
            "id": "12345678",
            "pmid": "12345678",
            "title": "EXAMPLE-GENE regulates cardiac function in heart failure",
            "abstract": "PubMed abstract stays.",
            "doi": "https://doi.org/10.1234/JCR.2023.001",
            "issns": [],
            "journal": "",
            "authors": ["Smith J"],
            "year": 2023,
            "mesh_terms": ["Heart Failure"],
            "article_types": ["Journal Article"],
        }
        pubmed_pmid_only = {
            "source": "pubmed",
            "id": "55500001",
            "title": "PubMed title for the methods note",
            "abstract": "From PubMed.",
            "doi": "",
            "issns": [],
            "journal": "",
            "year": 2021,
            "mesh_terms": [],
            "article_types": ["Journal Article"],
        }
        merged = ls.deduplicate([works[0], pubmed_same_doi, works[1], pubmed_pmid_only])
        self.assertEqual(len(merged), 2)
        doi_record = next(record for record in merged if record.get("pmid") == "12345678")
        self.assertEqual(doi_record["source"], "pubmed")
        self.assertEqual(doi_record["abstract"], "PubMed abstract stays.")
        self.assertEqual(doi_record["doi"], "10.1234/JCR.2023.001")
        self.assertIn("1234-5678", doi_record["issns"])
        self.assertEqual(doi_record["journal"], "Journal of Cardiovascular Research")
        self.assertIn("Heart Failure", doi_record["mesh_terms"])
        self.assertEqual(doi_record["sources"], ["pubmed", "openalex"])
        self.assertEqual(ls.easyscholar_stable_evidence_id(doi_record), "doi:10.1234/jcr.2023.001")
        pmid_record = next(record for record in merged if record.get("pmid") == "55500001")
        self.assertEqual(pmid_record["title"], "PubMed title for the methods note")
        self.assertIn("2222-3333", pmid_record["issns"])
        self.assertEqual(ls.easyscholar_stable_evidence_id(pmid_record), "pmid:55500001")

        with tempfile.TemporaryDirectory() as tmpdir:
            ranked_path = Path(tmpdir) / "ranked.json"
            metrics_path = Path(tmpdir) / "metrics.csv"
            enriched_path = Path(tmpdir) / "enriched.json"
            ls.write_json(ranked_path, {"records": merged})
            metrics_path.write_text(
                "Journal,Impact Factor,JCR-zone,ISSN\n"
                "Journal of Cardiovascular Research,8.5,Q1,1234-5678\n",
                encoding="utf-8",
            )
            ls.command_enrich_journal_metrics(type("Args", (), {
                "ranked_json": str(ranked_path),
                "journal_metrics": str(metrics_path),
                "cas_zones": None,
                "jcr_zones": None,
                "if_min": None,
                "if_max": None,
                "filter_to_matches": False,
                "output": str(enriched_path),
                "csv": None,
            })())
            enriched = ls.load_json(enriched_path)
            matched = next(record for record in enriched["records"] if "1234-5678" in record["issns"])
            self.assertEqual(matched["journal_metrics"]["impact_factor"], "8.5")
            self.assertEqual(matched["journal_metrics"]["jcr_zone"], "Q1")
            self.assertEqual(ls.easyscholar_stable_evidence_id(matched), "doi:10.1234/jcr.2023.001")

    def test_review_records_the_exact_openalex_query_and_not_the_email(self) -> None:
        def fake_source(source: str):
            def write(args: object) -> None:
                ls.write_json(args.output, {
                    "source": source,
                    "query": getattr(args, "query", ""),
                    "count": 1,
                    "hit_count": 4,
                    "records": [{
                        "source": source,
                        "id": "12345678" if source == "pubmed" else "W1001",
                        "pmid": "12345678",
                        "title": "EXAMPLE-GENE in heart failure",
                        "abstract": "Abstract.",
                        "authors": ["Smith J"],
                        "journal": "Journal of Cardiovascular Research",
                        "year": 2023,
                        "doi": "10.1234/jcr.2023.001",
                        "url": "https://doi.org/10.1234/jcr.2023.001",
                        "issns": ["1234-5678"],
                        "mesh_terms": [],
                        "article_types": ["Journal Article"],
                    }],
                })
            return write

        question = "EXAMPLE-GENE 在心血管疾病中的作用"
        pubmed_query = '(EXAMPLE-GENE[Title]) AND ("heart failure"[MeSH Terms]) AND "2020:2024"[dp]'
        with tempfile.TemporaryDirectory() as output_dir, patch.object(
            ls, "command_search_pubmed", side_effect=fake_source("pubmed")
        ), patch.object(
            ls, "command_search_openalex", side_effect=fake_source("openalex")
        ) as openalex, patch.object(
            ls, "command_enrich_journal_metrics",
            side_effect=lambda args: ls.write_json(args.output, ls.load_json(args.ranked_json)),
        ), patch.object(ls, "get_contact_email", return_value="polite@example.org"):
            ls.command_review(type("Args", (), {
                "question": question,
                "pubmed_query": pubmed_query,
                "limit": 20,
                "top_n": 5,
                "output": output_dir,
                "api_key": None,
                "arxiv": False,
                "wos_export": None,
                "citation_provider": None,
                "s2_api_key": None,
                "citation_cache": None,
                "journal_metrics": None,
                "no_journal_metrics": True,
                "cas_zones": None,
                "jcr_zones": None,
                "if_min": None,
                "if_max": None,
                "filter_journals": False,
                "easyscholar": False,
                "easyscholar_api_key": None,
                "easyscholar_cache": None,
                "easyscholar_min_interval": 1.0,
                "no_openalex": False,
                "openalex_api_key": "test-openalex-key",
                "no_verify": True,
                "openalex_query": None,
            })())
            plan = ls.load_json(Path(output_dir) / "search_plan.json")
            report = Path(output_dir, "report.md").read_text(encoding="utf-8")
        self.assertEqual(plan["openalex_query"], '(EXAMPLE-GENE) AND ("heart failure")')
        self.assertEqual(plan["openalex_filters"], {"publication_year": "2020-2024"})
        self.assertTrue(plan["openalex_api_key"])
        self.assertNotIn("polite@example.org", json.dumps(plan))
        self.assertEqual(openalex.call_args.args[0].query, plan["openalex_query"])
        self.assertEqual(openalex.call_args.args[0].publication_year, "2020-2024")
        self.assertIn(question, report)
        self.assertIn(plan["openalex_query"], report)
        self.assertIn(pubmed_query, report)
        self.assertIn("OpenAlex publication_year:2020-2024", report)
        self.assertIn("4 hits, 1 retrieved", report)
        self.assertIn("After DOI/PMID deduplication: 1", report)
        self.assertIn("Capped at", report)
        self.assertNotIn("科学问题回答", report)
        self.assertNotIn("polite@example.org", report)

    def test_priority_column_uses_relevance_sidecar(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            ranked_path = Path(tmpdir) / "ranked_all.json"
            priority_path = Path(tmpdir) / "priority_recommendations.json"
            report_path = Path(tmpdir) / "report.md"
            ls.write_json(ranked_path, {
                "created_at": "2026-11-19",
                "input_count": 2,
                "deduplicated_count": 2,
                "ranking_terms": ["EXAMPLE-GENE"],
                "query_plan": {
                    "pubmed_query": "(EXAMPLE-GENE)",
                    "openalex_query": "(EXAMPLE-GENE)",
                    "openalex_filters": {},
                    "limits": {"per_source_retrieval": 20, "ranked_top_n": 2},
                    "journal_filters": {},
                },
                "sources": [
                    {"source": "pubmed", "count": 1, "hit_count": 8, "query": "(EXAMPLE-GENE)"},
                    {"source": "openalex", "count": 1, "hit_count": 6, "query": "(EXAMPLE-GENE)"},
                ],
                "records": [
                    {
                        "rank": 1, "source": "pubmed", "id": "12345678", "pmid": "12345678",
                        "title": "EXAMPLE-GENE directly answers the question",
                        "journal": "Journal of Cardiovascular Research", "year": 2024,
                        "doi": "10.1000/core", "issns": [], "authors": ["Smith J"],
                        "abstract": "Direct evidence.", "article_types": ["Journal Article"],
                        "mesh_terms": [],
                    },
                    {
                        "rank": 2, "source": "pubmed", "id": "222", "pmid": "222",
                        "title": "Background paper", "journal": "Notes", "year": 2020,
                        "doi": "10.1000/background", "issns": [], "authors": ["Doe A"],
                        "abstract": "Context.", "article_types": ["Journal Article"],
                        "mesh_terms": [],
                    },
                ],
            })
            ls.write_json(priority_path, {
                "schema_version": "1.0",
                "artifact_type": "literature-priority-recommendations",
                "scope": "example-gene",
                "review_depth": "abstract",
                "default_for_selected": 1,
                "recommendations": {
                    "doi:10.1000/core": {
                        "priority": 3,
                        "reason_codes": ["direct-question-match"],
                    }
                },
            })
            ls.command_render_report(type("Args", (), {
                "ranked_json": str(ranked_path),
                "question": "What does EXAMPLE-GENE do in heart failure?",
                "top_n": 5,
                "output": str(report_path),
                "priority_recommendations": None,
            })())
            text = report_path.read_text(encoding="utf-8")
        self.assertIn("| 1 | EXAMPLE-GENE directly answers the question | Journal of Cardiovascular Research | 2024 | 12345678 | 10.1000/core | 3 |", text)
        self.assertIn("| 2 | Background paper | Notes | 2020 | 222 | 10.1000/background | 1 |", text)
        self.assertIn("| Priority |", text)
        self.assertIn("Capped at 20 records per database", text)

    def test_report_records_skipped_openalex_and_omits_default_priority(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            ranked_path = Path(tmpdir) / "ranked_all.json"
            plan_path = Path(tmpdir) / "search_plan.json"
            report_path = Path(tmpdir) / "report.md"
            plan = {
                "created_at": "2026-12-06",
                "pubmed_query": "(EXAMPLE-GENE)",
                "openalex_query": "",
                "openalex_filters": {},
                "limits": {"per_source_retrieval": 10, "ranked_top_n": 5},
                "journal_filters": {},
                "sources_attempted": ["pubmed", "openalex"],
                "sources_succeeded": ["pubmed"],
                "sources_failed": [{"source": "openalex", "reason": "no API key"}],
            }
            ls.write_json(plan_path, plan)
            ls.write_json(ranked_path, {
                "created_at": "2026-12-06",
                "input_count": 1,
                "deduplicated_count": 1,
                "query_plan": plan,
                "sources": [{"source": "pubmed", "count": 1, "hit_count": 3, "query": "(EXAMPLE-GENE)"}],
                "records": [{
                    "rank": 1, "source": "pubmed", "id": "1", "pmid": "1",
                    "title": "EXAMPLE-GENE", "journal": "J", "year": 2024,
                    "doi": "10.1000/x", "issns": [], "authors": [], "abstract": "",
                    "article_types": [], "mesh_terms": [],
                }],
            })
            ls.command_render_report(type("Args", (), {
                "ranked_json": str(ranked_path),
                "question": "EXAMPLE-GENE?",
                "top_n": 5,
                "output": str(report_path),
                "priority_recommendations": None,
            })())
            text = report_path.read_text(encoding="utf-8")
        self.assertIn("Databases: PubMed (OpenAlex skipped: no API key)", text)
        self.assertIn("PubMed query: `(EXAMPLE-GENE)`", text)
        self.assertIn("OpenAlex: skipped (no API key)", text)
        self.assertNotIn("| Priority |", text)
        self.assertIn("OpenAlex skipped: no API key", text.split("## Limitations", 1)[1])

    def test_workflow_plan_for_openalex_does_not_browse(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            output_path = Path(tmpdir) / "workflow.json"
            ls.command_workflow_plan(type("Args", (), {
                "question": "EXAMPLE-GENE",
                "targets": "OpenAlex",
                "limit": 10,
                "top_n": 5,
                "journal_metrics": None,
                "cas_zones": None,
                "jcr_zones": None,
                "if_min": None,
                "if_max": None,
                "citation_weight": "none",
                "output": str(output_path),
            })())
            result = ls.load_json(output_path)
        step_ids = [step["id"] for step in result["steps"]]
        self.assertIn("search_openalex", step_ids)
        self.assertNotIn("search_pubmed", step_ids)
        self.assertIn("openalex_query", result["draft_queries"])
        serialized = json.dumps(result)
        self.assertNotIn("web-access", serialized)
        self.assertNotIn("campus", serialized.lower())


class TestPriorityAliases(unittest.TestCase):
    def test_doi_first_and_report_aliases(self) -> None:
        record = {"doi": "https://doi.org/10.1000/CORE. ", "pmid": "12345678", "title": "Core study", "source": "pubmed"}
        self.assertEqual(ls.easyscholar_stable_evidence_id(record), "doi:10.1000/core")
        for key in ("doi:10.1000/core", "10.1000/CORE.", "https://doi.org/10.1000/CORE", "pmid:12345678", "12345678"):
            with self.subTest(key=key), tempfile.TemporaryDirectory() as tmpdir:
                ranked = Path(tmpdir) / "ranked.json"
                priority = Path(tmpdir) / "priority.json"
                report = Path(tmpdir) / "report.md"
                ls.write_json(ranked, {"records": [record]})
                ls.write_json(priority, {"recommendations": {key: {"priority": 3}}})
                self.assertEqual(ls.priority_level(record, {key: 3}), 3)
                ls.command_render_report(argparse.Namespace(ranked_json=str(ranked), priority_recommendations=str(priority), top_n=5, question="Question", output=str(report)))
                self.assertIn("| 3 |", report.read_text(encoding="utf-8"))

    def test_unknown_key_warns_and_conflicting_aliases_fail(self) -> None:
        record = {"doi": "10.1000/core", "pmid": "12345678"}
        with tempfile.TemporaryDirectory() as tmpdir:
            priority = Path(tmpdir) / "priority.json"
            ls.write_json(priority, {"recommendations": {"10.1000/unknown": {"priority": 3}}})
            with patch("sys.stderr") as stderr:
                self.assertEqual(ls.load_priority_levels(priority, [record]), {})
                self.assertIn("unmatched priority recommendation key", str(stderr.write.call_args_list))
            ls.write_json(priority, {"recommendations": {"10.1000/core": {"priority": 3}, "pmid:12345678": {"priority": 2}}})
            with self.assertRaisesRegex(ValueError, "conflicting priority aliases"):
                ls.load_priority_levels(priority, [record])


class TestRecommendPriority(unittest.TestCase):
    """The recommend-priority draft: canonical keys, a mix of 2/3, no all-1s."""

    def _write_ranked(self, tmpdir: str) -> Path:
        records = [
            {
                "rank": 1, "source": "pubmed", "id": "111", "pmid": "111", "doi": "10.1000/core",
                "title": "EXAMPLE-GENE directly answers the question", "year": 2024,
                "score": 12.0, "relevance_score": 0.9, "identity": {"status": "verified"},
            },
            {
                "rank": 2, "source": "pubmed", "id": "222", "pmid": "222", "doi": "10.1000/mid",
                "title": "EXAMPLE-GENE mechanism in heart failure", "year": 2023,
                "score": 8.0, "relevance_score": 0.5, "article_types": ["Journal Article"],
                "identity": {"status": "verified"},
            },
            {
                "rank": 3, "source": "pubmed", "id": "333", "pmid": "333",
                "title": "Cardiovascular background review", "year": 2022,
                "score": 6.0, "relevance_score": 0.3, "article_types": ["Journal Article", "Review"],
            },
            {
                "rank": 4, "source": "pubmed", "id": "444", "pmid": "444", "doi": "10.1000/mismatch",
                "title": "Fabricated EXAMPLE-GENE paper", "year": 2021,
                "score": 11.0, "relevance_score": 0.9, "identity": {"status": "mismatch"},
            },
            {
                "rank": 5, "source": "pubmed", "id": "555", "pmid": "555", "doi": "10.1000/low",
                "title": "Unrelated short note", "year": 2020,
                "score": 1.0, "relevance_score": 0.0,
            },
        ]
        ranked = Path(tmpdir) / "literature_run" / "ranked_all.json"
        ranked.parent.mkdir(parents=True, exist_ok=True)
        ls.write_json(ranked, {"records": records, "ranking_terms": ["EXAMPLE-GENE", "cardiovascular"]})
        return ranked

    def test_recommend_priority_writes_canonical_keys_and_mixed_levels(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            ranked = self._write_ranked(tmpdir)
            ls.command_recommend_priority(argparse.Namespace(
                ranked_json=str(ranked),
                scope=None,
                review_depth="abstract",
                max_priority_3=5,
                max_priority_2=10,
                output=None,
            ))
            sidecar = ls.load_json(ranked.parent / "priority_recommendations.json")
        self.assertEqual(sidecar["schema_version"], "1.0")
        self.assertEqual(sidecar["artifact_type"], "literature-priority-recommendations")
        # Scope defaults to the slugified ranked-file directory name.
        self.assertEqual(sidecar["scope"], "literature-run")
        self.assertEqual(sidecar["review_depth"], "abstract")
        self.assertEqual(sidecar["default_for_selected"], 1)
        self.assertEqual(sidecar["recommendations"], {
            # High relevance + strong score: top slice is Priority 3.
            "doi:10.1000/core": {"priority": 3, "reason_codes": ["direct-question-match"]},
            # relevance_score 0.5 is a 3 but below 0.75, so essential-for-question.
            "doi:10.1000/mid": {"priority": 3, "reason_codes": ["essential-for-question"]},
            # Identity mismatch is never promoted to Priority 3.
            "doi:10.1000/mismatch": {"priority": 2, "reason_codes": ["important-evidence"]},
            # No DOI: the canonical key stays PMID-first; review article code.
            "pmid:333": {"priority": 2, "reason_codes": ["high-value-review"]},
        })
        # Unrelated record is not recommended at all; the set stays compact.
        self.assertNotIn("doi:10.1000/low", sidecar["recommendations"])

    def test_report_renders_the_draft_with_a_priority_mix(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            ranked = self._write_ranked(tmpdir)
            sidecar_path = ranked.parent / "priority_recommendations.json"
            ls.command_recommend_priority(argparse.Namespace(
                ranked_json=str(ranked), scope="example-gene-cvd", review_depth="abstract",
                max_priority_3=5, max_priority_2=10, output=str(sidecar_path),
            ))
            report_path = ranked.parent / "report.md"
            ls.command_render_report(argparse.Namespace(
                ranked_json=str(ranked), question="What does EXAMPLE-GENE do?",
                top_n=10, output=str(report_path), priority_recommendations=None,
            ))
            text = report_path.read_text(encoding="utf-8")
        self.assertIn("| 1 | EXAMPLE-GENE directly answers the question |  | 2024 | 111 | 10.1000/core |  |  |  | 3 | verified |", text)
        self.assertIn("| 2 | EXAMPLE-GENE mechanism in heart failure |  | 2023 | 222 | 10.1000/mid |  |  |  | 3 | verified |", text)
        self.assertIn("| 4 | Fabricated EXAMPLE-GENE paper |  | 2021 | 444 | 10.1000/mismatch |  |  |  | 2 | mismatch |", text)
        self.assertIn("| 3 | Cardiovascular background review |  | 2022 | 333 |  |  |  |  | 2 |", text)
        self.assertIn("| 5 | Unrelated short note |  | 2020 | 555 | 10.1000/low |  |  |  | 1 |", text)

    def test_no_relevance_scores_falls_back_to_priority_2_only(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            ranked = Path(tmpdir) / "ranked_all.json"
            ls.write_json(ranked, {"records": [
                {"rank": 1, "source": "pubmed", "id": "111", "pmid": "111", "doi": "10.1000/old",
                 "title": "Old ranked record without relevance", "score": 10.0},
                {"rank": 2, "source": "pubmed", "id": "222", "pmid": "222", "doi": "10.1000/weak",
                 "title": "Weak record", "score": 2.0},
            ]})
            ls.command_recommend_priority(argparse.Namespace(
                ranked_json=str(ranked), scope="legacy", review_depth="abstract",
                max_priority_3=5, max_priority_2=10, output=None,
            ))
            sidecar = ls.load_json(ranked.parent / "priority_recommendations.json")
        # Without relevance evidence the draft never claims a direct question match.
        self.assertEqual(sidecar["recommendations"], {
            "doi:10.1000/old": {"priority": 2, "reason_codes": ["important-evidence"]},
        })

    def test_review_writes_the_draft_sidecar_and_preserves_existing_edits(self) -> None:
        def fake_pubmed(args: argparse.Namespace) -> None:
            ls.write_json(args.output, {
                "source": "pubmed",
                "records": [
                    {"doi": "10.1000/core", "title": "EXAMPLE-GENE cardiovascular answer", "year": 2024,
                     "abstract": "EXAMPLE-GENE in cardiovascular disease.", "source": "pubmed"},
                ],
            })

        def args_for(output_dir, **extra):
            base = {
                "question": "EXAMPLE-GENE cardiovascular",
                "pubmed_query": "(EXAMPLE-GENE) AND (cardiovascular)",
                "limit": 5, "top_n": 5, "output": output_dir,
                "api_key": None, "arxiv": False, "wos_export": None,
                "citation_provider": None, "s2_api_key": None, "citation_cache": None,
                "journal_metrics": None, "no_journal_metrics": True,
                "cas_zones": None, "jcr_zones": None, "if_min": None, "if_max": None,
                "filter_journals": False, "easyscholar": False, "easyscholar_api_key": None,
                "easyscholar_cache": None, "easyscholar_min_interval": 1.0,
                "no_openalex": True, "no_verify": True, "openalex_query": None,
                "baseline": None,
            }
            base.update(extra)
            return type("Args", (), base)()

        with tempfile.TemporaryDirectory() as output_dir:
            with patch.object(ls, "command_search_pubmed", side_effect=fake_pubmed):
                ls.command_review(args_for(output_dir))
            sidecar_path = Path(output_dir) / "priority_recommendations.json"
            self.assertTrue(sidecar_path.exists())
            sidecar = ls.load_json(sidecar_path)
            self.assertEqual(sidecar["artifact_type"], "literature-priority-recommendations")
            # Scope is slugified (underscores → hyphens), matching project_scope_slug().
            self.assertEqual(sidecar["scope"], ls.project_scope_slug(Path(output_dir).name))
            self.assertIn("doi:10.1000/core", sidecar["recommendations"])
            self.assertEqual(sidecar["recommendations"]["doi:10.1000/core"]["priority"], 3)
            report = Path(output_dir, "report.md").read_text(encoding="utf-8")
            # The Priority column is not stuck at 1 on a fresh run.
            self.assertIn("| 3 |", report)

            # A hand-edited sidecar is preserved on a re-run.
            sidecar["recommendations"]["doi:10.1000/core"] = {"priority": 2, "reason_codes": ["important-evidence"]}
            ls.write_json(sidecar_path, sidecar)
            with patch.object(ls, "command_search_pubmed", side_effect=fake_pubmed):
                ls.command_review(args_for(output_dir))
            self.assertEqual(
                ls.load_json(sidecar_path)["recommendations"]["doi:10.1000/core"]["priority"], 2,
            )
            report = Path(output_dir, "report.md").read_text(encoding="utf-8")
            self.assertIn("| 2 |", report)
            self.assertNotIn("| 3 |", report)

        with tempfile.TemporaryDirectory() as output_dir:
            with patch.object(ls, "command_search_pubmed", side_effect=fake_pubmed):
                ls.command_review(args_for(output_dir, no_priority_recommendations=True))
            self.assertFalse((Path(output_dir) / "priority_recommendations.json").exists())

    def test_review_scope_and_report_metrics(self) -> None:
        def fake_pubmed(args: argparse.Namespace) -> None:
            ls.write_json(args.output, {
                "source": "pubmed",
                "records": [{
                    "doi": "10.1000/core", "pmid": "38982742", "title": "EXAMPLE-GENE cardiovascular answer",
                    "year": 2024, "journal": "Heart Journal",
                    "abstract": "EXAMPLE-GENE in cardiovascular disease.", "source": "pubmed",
                }],
            })

        def attach_metrics(args: argparse.Namespace) -> None:
            data = ls.load_json(args.ranked_json)
            for record in data["records"]:
                record["journal_metrics"] = {"impact_factor": "12.4", "jcr_zone": "Q1", "cas_zone": ""}
                record["easyscholar"] = {"official_rank": {"all": {"sciUp": "1区"}}}
            ls.write_json(args.ranked_json, data)

        with tempfile.TemporaryDirectory() as output_dir:
            with patch.object(ls, "command_search_pubmed", side_effect=fake_pubmed), \
                    patch.object(ls, "command_enrich_journal_metrics", side_effect=attach_metrics):
                ls.command_review(type("Args", (), {
                    "question": "EXAMPLE-GENE cardiovascular",
                    "pubmed_query": "(EXAMPLE-GENE) AND (cardiovascular)",
                    "limit": 5, "top_n": 5, "output": output_dir,
                    "api_key": None, "arxiv": False, "wos_export": None,
                    "citation_provider": None, "s2_api_key": None, "citation_cache": None,
                    "journal_metrics": "bundled", "no_journal_metrics": False,
                    "cas_zones": None, "jcr_zones": None, "if_min": None, "if_max": None,
                    "filter_journals": False, "easyscholar": False, "easyscholar_api_key": None,
                    "easyscholar_cache": None, "easyscholar_min_interval": 1.0,
                    "no_openalex": True, "no_verify": True, "openalex_query": None,
                    "baseline": None, "scope": "sglt2_hfpef_fibrosis",
                    "no_priority_recommendations": False,
                })())
            sidecar = ls.load_json(Path(output_dir) / "priority_recommendations.json")
            self.assertEqual(sidecar["scope"], "sglt2-hfpef-fibrosis")
            report = Path(output_dir, "report.md").read_text(encoding="utf-8")
            self.assertIn("| IF | JCR | CAS |", report)
            self.assertIn("| 12.4 | Q1 | 1区 |", report)



class TestIncrementalReview(unittest.TestCase):
    def test_second_review_writes_delta_and_skips_unchanged_enrichment(self) -> None:
        def pubmed_first(args: object) -> None:
            ls.write_json(
                args.output,
                {
                    "source": "pubmed",
                    "count": 1,
                    "records": [
                        {"doi": "10.1/keep", "title": "Keep me", "year": 2020, "abstract": "same", "source": "pubmed"}
                    ],
                },
            )

        def pubmed_second(args: object) -> None:
            ls.write_json(
                args.output,
                {
                    "source": "pubmed",
                    "count": 2,
                    "records": [
                        {"doi": "10.1/keep", "title": "Keep me", "year": 2020, "abstract": "same", "source": "pubmed"},
                        {"doi": "10.1/new", "title": "Brand new paper", "year": 2024, "abstract": "novel", "source": "pubmed"},
                    ],
                },
            )

        citation_calls = {"n": 0}

        def fake_citations(args: object) -> None:
            citation_calls["n"] += 1
            data = ls.load_json(args.ranked_json)
            for record in data["records"]:
                record["citation"] = {"provider": "crossref", "citation_count": 9}
            ls.write_json(args.output, data)

        def args_for(output_dir, pubmed_note=None):
            return type("Args", (), {
                "question": "keep vs new",
                "pubmed_query": "keep",
                "limit": 5,
                "top_n": 5,
                "output": output_dir,
                "api_key": None,
                "arxiv": False,
                "wos_export": None,
                "citation_provider": "crossref",
                "s2_api_key": None,
                "citation_cache": None,
                "journal_metrics": None,
                "no_journal_metrics": True,
                "cas_zones": None,
                "jcr_zones": None,
                "if_min": None,
                "if_max": None,
                "filter_journals": False,
                "easyscholar": False,
                "easyscholar_api_key": None,
                "easyscholar_cache": None,
                "easyscholar_min_interval": 1.0,
                "no_openalex": True,
                "no_verify": True,
                "openalex_query": None,
                "baseline": None,
            })()

        with tempfile.TemporaryDirectory() as output_dir:
            with patch.object(ls, "command_search_pubmed", side_effect=pubmed_first), patch.object(
                ls, "command_enrich_citations", side_effect=fake_citations
            ):
                ls.command_review(args_for(output_dir))
            with patch.object(ls, "command_search_pubmed", side_effect=pubmed_second), patch.object(
                ls, "command_enrich_citations", side_effect=fake_citations
            ):
                ls.command_review(args_for(output_dir))

            data = ls.load_json(Path(output_dir) / "ranked_all.json")
            incremental = data["incremental"]["counts"]
            self.assertEqual(incremental["added"], 1)
            self.assertEqual(incremental["unchanged"], 1)
            statuses = {r["doi"]: r["incremental"] for r in data["records"]}
            self.assertEqual(statuses["10.1/keep"], "unchanged")
            self.assertEqual(statuses["10.1/new"], "added")
            # Unchanged enrichment was copied forward; only the new record was sent to enrich on the second run.
            self.assertEqual(citation_calls["n"], 2)
            self.assertEqual(
                next(r["citation"]["citation_count"] for r in data["records"] if r["doi"] == "10.1/keep"),
                9,
            )
            changed = ls.load_json(Path(output_dir) / "ranked_changed.json")
            self.assertEqual([r["doi"] for r in changed["records"]], ["10.1/new"])
            report = Path(output_dir, "report.md").read_text(encoding="utf-8")
            self.assertIn("## Incremental", report)
            self.assertIn("Added: 1", report)


class TestVerifyIdentitiesCommand(unittest.TestCase):
    def test_command_flags_a_mismatched_title(self) -> None:
        def request_text(url: str, rate_name: str, interval: float) -> str:
            if "esummary" in url:
                return json.dumps({
                    "result": {
                        "111": {
                            "title": "A real paper about GPLD1",
                            "pubdate": "2021",
                            "articleids": [{"idtype": "doi", "value": "10.1/abc"}],
                        }
                    }
                })
            if "idconv" in url:
                return json.dumps({"status": "ok", "records": [{"pmid": "111", "doi": "10.1/abc"}]})
            if "crossref" in url:
                return json.dumps({"message": {"title": ["A real paper about GPLD1"], "issued": {"date-parts": [[2021]]}}})
            raise AssertionError(url)

        with tempfile.TemporaryDirectory() as directory, patch.object(ls, "request_text", side_effect=request_text):
            ranked = Path(directory) / "ranked_all.json"
            ls.write_json(ranked, {"records": [
                {"doi": "10.1/abc", "pmid": "111", "title": "Completely fabricated oncology title", "year": 2021, "score": 12, "score_reasons": ["title matches"]}
            ]})
            ls.command_verify_identities(type("Args", (), {
                "ranked_json": str(ranked),
                "output": None,
                "verify_cache": str(Path(directory) / "cache.json"),
                "api_key": None,
                "no_verify": False,
            })())
            data = ls.load_json(ranked)
            self.assertEqual(data["records"][0]["identity"]["status"], "mismatch")
            self.assertLess(data["records"][0]["score"], 12)
            self.assertEqual(data["identity_verification"]["counts"]["mismatch"], 1)


class TestOpenAlexWildcardQuery(unittest.TestCase):
    def test_wildcard_uses_search_exact(self) -> None:
        captured: dict[str, object] = {}

        def fake_request(url: str, rate_name: str, min_interval: float, retries: int = 3) -> str:
            captured["url"] = url
            return (FIXTURES / "openalex_sample.json").read_text(encoding="utf-8")

        with tempfile.TemporaryDirectory() as tmpdir, patch.object(ls, "request_text", side_effect=fake_request):
            output_path = Path(tmpdir) / "openalex.json"
            ls.command_search_openalex(type("Args", (), {
                "query": "protein*",
                "limit": 5,
                "publication_year": None,
                "output": str(output_path),
                "openalex_api_key": "test-openalex-key",
            })())
            payload = ls.load_json(output_path)
        query = ls.urllib.parse.parse_qs(ls.urllib.parse.urlsplit(str(captured["url"])).query)
        self.assertEqual(query["search.exact"], ["protein*"])
        self.assertNotIn("search", query)
        self.assertEqual(payload["search_field"], "search.exact")

    def test_pubmed_field_tags_are_stripped_before_openalex_search(self) -> None:
        captured: dict[str, str] = {}

        def fake_request(url: str, rate_name: str, min_interval: float, retries: int = 3) -> str:
            captured["url"] = url
            return (FIXTURES / "openalex_sample.json").read_text(encoding="utf-8")

        with tempfile.TemporaryDirectory() as tmpdir, patch.object(ls, "request_text", side_effect=fake_request):
            ls.command_search_openalex(type("Args", (), {
                "query": "protein*[tiab] AND heart",
                "limit": 5,
                "publication_year": None,
                "output": str(Path(tmpdir) / "openalex.json"),
                "openalex_api_key": None,
            })())
        query = ls.urllib.parse.parse_qs(ls.urllib.parse.urlsplit(captured["url"]).query)
        self.assertEqual(query["search.exact"], ["protein* AND heart"])
        self.assertTrue(ls.openalex_uses_exact_search("protein* AND heart"))


class TestSearchUsability(unittest.TestCase):
    def test_lookup_title_uses_pubmed_title_query(self) -> None:
        calls: list[str] = []

        def fake_request(url: str, rate_name: str, min_interval: float, retries: int = 3) -> str:
            calls.append(url)
            if "esearch.fcgi" in url:
                return json.dumps({"esearchresult": {"count": "1", "idlist": ["12345678"]}})
            if "efetch.fcgi" in url:
                return (FIXTURES / "pubmed_sample.xml").read_text(encoding="utf-8")
            raise AssertionError(url)

        with tempfile.TemporaryDirectory() as tmpdir, patch.object(ls, "request_text", side_effect=fake_request):
            output_path = Path(tmpdir) / "title.json"
            ls.command_lookup_title(type("Args", (), {
                "title": "EXAMPLE-GENE regulates cardiac function in heart failure",
                "limit": 5,
                "output": str(output_path),
                "api_key": None,
            })())
            payload = ls.load_json(output_path)
        self.assertIn("%5BTitle%5D", calls[0])
        self.assertEqual(payload["source"], "pubmed")
        self.assertEqual(payload["records"][0]["pmid"], "12345678")

    def test_fetch_ids_by_pmid_skips_esearch(self) -> None:
        calls: list[str] = []

        def fake_request(url: str, rate_name: str, min_interval: float, retries: int = 3) -> str:
            calls.append(url)
            if "efetch.fcgi" in url:
                return (FIXTURES / "pubmed_sample.xml").read_text(encoding="utf-8")
            raise AssertionError(f"unexpected {url}")

        with tempfile.TemporaryDirectory() as tmpdir, patch.object(ls, "request_text", side_effect=fake_request):
            output_path = Path(tmpdir) / "ids.json"
            ls.command_fetch_ids(type("Args", (), {
                "pmid": ["12345678,87654321"],
                "doi": None,
                "output": str(output_path),
                "api_key": None,
            })())
            payload = ls.load_json(output_path)
        self.assertTrue(all("efetch.fcgi" in url for url in calls))
        self.assertEqual(payload["count"], 2)
        self.assertEqual(payload["unresolved"], [])

    def test_show_prints_selected_fields(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            output_path = Path(tmpdir) / "table.txt"
            ls.command_show_records(type("Args", (), {
                "input": str(FIXTURES / "ranked_sample.json"),
                "top": 2,
                "fields": "year,title",
                "output": str(output_path),
            })())
            text = output_path.read_text(encoding="utf-8")
        self.assertIn("year", text.splitlines()[0])
        self.assertIn("title", text.splitlines()[0])
        self.assertGreaterEqual(len(text.splitlines()), 3)

    def test_easyscholar_stops_after_max_seconds(self) -> None:
        clock = {"now": 0.0}

        def monotonic() -> float:
            return clock["now"]

        def fake_fetch(name: str, api_key: str, min_interval: float = 1.0) -> dict:
            clock["now"] += 10
            return {
                "publication_name": name,
                "official_rank": {"all": {"jcr": "Q1"}},
                "custom_rank": [],
                "fetched_at": "2026-01-01",
            }

        records = [
            {"source": "pubmed", "id": "1", "title": "A", "journal": "Journal One", "year": 2020, "doi": "10.1/a", "issn": "", "score": 1, "score_reasons": []},
            {"source": "pubmed", "id": "2", "title": "B", "journal": "Journal Two", "year": 2021, "doi": "10.1/b", "issn": "", "score": 1, "score_reasons": []},
        ]
        with tempfile.TemporaryDirectory() as tmpdir, patch.object(ls.time, "monotonic", side_effect=monotonic), patch.object(
            ls, "fetch_easyscholar_rank", side_effect=fake_fetch
        ), patch.object(ls, "get_easyscholar_api_key", return_value="test-key"):
            ranked = Path(tmpdir) / "ranked.json"
            output = Path(tmpdir) / "out.json"
            cache = Path(tmpdir) / "cache.json"
            ls.write_json(ranked, {"records": records})
            ls.command_enrich_easyscholar(type("Args", (), {
                "ranked_json": str(ranked),
                "output": str(output),
                "selection_json": None,
                "easyscholar_api_key": "test-key",
                "cache": str(cache),
                "min_interval": 0.0,
                "max_seconds": 1,
                "csv": None,
            })())
            payload = ls.load_json(output)
        enrichment = payload["easyscholar_enrichment"]
        self.assertEqual(enrichment["status"], "partial")
        self.assertEqual(enrichment["stopped_early"], "max-seconds")
        self.assertEqual(enrichment["api_calls"], 1)



if __name__ == "__main__":
    unittest.main()


class TestStripJournalAbbreviation(unittest.TestCase):
    def test_pubmed_suffix_stripped(self) -> None:
        self.assertEqual(
            ls.strip_journal_abbreviation("Cellular and molecular life sciences : CMLS"),
            "Cellular and molecular life sciences",
        )

    def test_fullwidth_colon_variant(self) -> None:
        self.assertEqual(
            ls.strip_journal_abbreviation("Some Journal\uff1aCMLS"),
            "Some Journal",
        )

    def test_uppercase_multiword_abbrev_stripped(self) -> None:
        self.assertEqual(
            ls.strip_journal_abbreviation("J Physiol : J PHYSIOL-LONDON"),
            "J Physiol",
        )

    def test_tail_with_trailing_period_stripped(self) -> None:
        self.assertEqual(ls.strip_journal_abbreviation("A Journal : AJ."), "A Journal")

    def test_no_colon_untouched(self) -> None:
        self.assertEqual(ls.strip_journal_abbreviation("Nature"), "Nature")

    def test_lowercase_subtitle_survives(self) -> None:
        title = "The Journal of nutrition: current developments"
        self.assertEqual(ls.strip_journal_abbreviation(title), title)

    def test_empty(self) -> None:
        self.assertEqual(ls.strip_journal_abbreviation(""), "")
        self.assertEqual(ls.strip_journal_abbreviation("   "), "")


def easyscholar_rank_result(name: str) -> dict:
    return {
        "publication_name": name,
        "official_rank": {"all": {"IF": "6.5"}},
        "custom_rank": [],
        "fetched_at": "2026-01-01T00:00:00+00:00",
    }


class TestEnrichEasyScholarJournalMatching(unittest.TestCase):
    """Suffix stripping, ISSN priority, and cache-key compatibility."""

    def run_enrich(self, records, fetch_by_name, journal_metrics="missing-metrics.csv", cache_seed=None):
        with tempfile.TemporaryDirectory() as tmp:
            ranked = Path(tmp) / "ranked.json"
            output = Path(tmp) / "out.json"
            cache = Path(tmp) / "cache.json"
            ranked.write_text(json.dumps({"records": records}), encoding="utf-8")
            if cache_seed is not None:
                cache.write_text(json.dumps({"version": 1, "entries": cache_seed}), encoding="utf-8")
            args = argparse.Namespace(
                ranked_json=str(ranked),
                output=str(output),
                csv=None,
                selection_json=None,
                easyscholar_api_key="test-key",
                cache=str(cache),
                journal_metrics=journal_metrics,
                min_interval=0.0,
                max_seconds=None,
            )
            captured: list[str] = []

            def fake_fetch(publication_name, api_key, min_interval=1.0):
                captured.append(publication_name)
                return fetch_by_name.get(publication_name)

            with patch.object(ls, "fetch_easyscholar_rank", side_effect=fake_fetch):
                ls.command_enrich_easyscholar(args)
            data = json.loads(output.read_text(encoding="utf-8"))
            cache_data = json.loads(cache.read_text(encoding="utf-8"))
            return data, captured, cache_data

    def test_suffix_stripped_before_the_name_query(self) -> None:
        record = {"journal": "Cellular and molecular life sciences : CMLS", "issns": []}
        short_name = "Cellular and molecular life sciences"
        data, captured, cache_data = self.run_enrich([record], {short_name: easyscholar_rank_result(short_name)})
        self.assertEqual(captured, [short_name])
        enriched = data["records"][0]["easyscholar"]
        self.assertEqual(enriched["query_name"], short_name)
        self.assertEqual(enriched["query_source"], "name")
        self.assertEqual(enriched["match_method"], "exact")
        self.assertEqual(enriched["cache_key"], "cellular and molecular life sciences")
        self.assertIn("cellular and molecular life sciences", cache_data["entries"])
        self.assertEqual(data["easyscholar_enrichment"]["issn_name_resolved"], 0)
        self.assertEqual(data["easyscholar_enrichment"]["journal_metrics_source"], None)

    def test_issn_takes_priority_over_a_mismatched_name(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            metrics = Path(tmp) / "metrics.csv"
            metrics.write_text(
                "Journal,Abbreviation,ISSN\nOFFICIAL JOURNAL NAME,OFF J,1420-682X\n",
                encoding="utf-8",
            )
            record = {"journal": "Wrong name : WRNG", "issns": ["1420-682X"]}
            data, captured, _cache = self.run_enrich(
                [record],
                {"OFFICIAL JOURNAL NAME": easyscholar_rank_result("OFFICIAL JOURNAL NAME")},
                journal_metrics=str(metrics),
            )
        self.assertEqual(captured, ["OFFICIAL JOURNAL NAME"])
        enriched = data["records"][0]["easyscholar"]
        self.assertEqual(enriched["query_name"], "OFFICIAL JOURNAL NAME")
        self.assertEqual(enriched["query_source"], "issn")
        self.assertEqual(data["easyscholar_enrichment"]["issn_name_resolved"], 1)
        self.assertEqual(data["easyscholar_enrichment"]["journal_metrics_source"], str(metrics))

    def test_unknown_issn_falls_back_to_the_cleaned_name(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            metrics = Path(tmp) / "metrics.csv"
            metrics.write_text("Journal,Abbreviation,ISSN\nOTHER JOURNAL,OJ,1111-2222\n", encoding="utf-8")
            record = {"journal": "Unknown journal : UJ", "issns": ["0000-0000"]}
            data, captured, _cache = self.run_enrich(
                [record],
                {"Unknown journal": easyscholar_rank_result("Unknown journal")},
                journal_metrics=str(metrics),
            )
        self.assertEqual(captured, ["Unknown journal"])
        self.assertEqual(data["records"][0]["easyscholar"]["query_source"], "name")
        self.assertEqual(data["records"][0]["easyscholar"]["query_name"], "Unknown journal")

    def test_bundled_csv_resolves_official_names_by_linking_issn_and_abbreviation(self) -> None:
        records = [
            ls.parse_openalex_work({"primary_location": {"source": {
                "issn": ["1941-3297"],
                "issn_l": "1941-3289",
            }}}),
            {"journal": "Journal of the American College of Cardiology", "journal_abbreviations": ["J Am Coll Cardiol"]},
        ]
        official_names = ["Circulation-Heart Failure", "JACC-Journal of the American College of Cardiology"]
        data, captured, _cache = self.run_enrich(
            records, {name: easyscholar_rank_result(name) for name in official_names},
            journal_metrics=str(ls.DEFAULT_JOURNAL_METRICS),
        )
        self.assertEqual(captured, official_names)
        self.assertEqual([r["easyscholar"]["query_source"] for r in data["records"]], ["issn_l", "name"])

    def test_legacy_cache_key_still_hits(self) -> None:
        record = {"journal": "Cellular and molecular life sciences : CMLS", "issns": []}
        legacy_key = "cellular and molecular life sciences cmls"
        short_name = "Cellular and molecular life sciences"
        seed = {legacy_key: easyscholar_rank_result(short_name)}
        data, captured, _cache = self.run_enrich([record], {}, cache_seed=seed)
        self.assertEqual(captured, [], "the legacy cache entry must prevent an API call")
        self.assertEqual(data["easyscholar_enrichment"]["cache_hits"], 1)
        self.assertEqual(data["easyscholar_enrichment"]["api_calls"], 0)
        self.assertEqual(data["records"][0]["easyscholar"]["matched_name"], short_name)
