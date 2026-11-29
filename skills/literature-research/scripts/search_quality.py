#!/usr/bin/env python3
"""Incremental run comparison, identity verification, and relevance scores.

Used by literature_search.py. Network access is injected by the caller so
tests never open sockets. DOI/PMID checks use only public NCBI and Crossref
APIs; there is no unofficial full-text resolver here.
"""

from __future__ import annotations

import hashlib
import json
import re
import unicodedata
import urllib.parse
from collections.abc import Callable
from typing import Any

RequestText = Callable[[str, str, float], str]

NCBI_IDCONV = "https://www.ncbi.nlm.nih.gov/pmc/utils/idconv/v1.0/"
NCBI_EUTILS = "https://eutils.ncbi.nlm.nih.gov/entrez/eutils"
CROSSREF_WORKS = "https://api.crossref.org/works"

# Title agreement: token Jaccard, or containment of the shorter title.
TITLE_JACCARD_OK = 0.62

# Status values written onto each record under `identity`.
STATUS_VERIFIED = "verified"
STATUS_MISMATCH = "mismatch"
STATUS_NOT_FOUND = "not_found"
STATUS_UNCHECKED = "unchecked"
STATUS_PARTIAL = "partial"

INCREMENTAL_ADDED = "added"
INCREMENTAL_UPDATED = "updated"
INCREMENTAL_UNCHANGED = "unchanged"
INCREMENTAL_DROPPED = "dropped"

# Fields whose change marks an existing evidence ID as updated.
_FINGERPRINT_FIELDS = ("title", "year", "doi", "pmid", "abstract", "journal")

# Enrichment copied forward for unchanged records so a repeated review does
# not re-query citation or journal APIs for the same papers.
_ENRICHMENT_KEYS = (
    "citation",
    "journal_metrics",
    "easyscholar",
    "cas_zone",
    "jcr_zone",
    "impact_factor",
    "identity",
)


def compact_space(value: Any) -> str:
    return re.sub(r"\s+", " ", str(value or "")).strip()


def normalize_title(value: Any) -> str:
    text = unicodedata.normalize("NFKC", str(value or "")).lower()
    text = re.sub(r"[\W_]+", " ", text, flags=re.UNICODE)
    return compact_space(text)


def title_tokens(value: Any) -> set[str]:
    return {token for token in normalize_title(value).split() if len(token) > 1}


def titles_agree(left: Any, right: Any) -> bool:
    """True when two titles likely name the same paper."""
    a = normalize_title(left)
    b = normalize_title(right)
    if not a or not b:
        return False
    if a == b:
        return True
    if a in b or b in a:
        shorter, longer = (a, b) if len(a) <= len(b) else (b, a)
        if len(shorter) >= 24 or len(shorter.split()) >= 4:
            return True
    ta, tb = title_tokens(left), title_tokens(right)
    if not ta or not tb:
        return False
    return len(ta & tb) / len(ta | tb) >= TITLE_JACCARD_OK


def clean_doi(value: Any) -> str:
    text = str(value or "").strip().lower()
    text = re.sub(r"^https?://(dx\.)?doi\.org/", "", text)
    text = re.sub(r"^doi:\s*", "", text)
    return text.strip(" .")


def clean_pmid(value: Any) -> str:
    match = re.search(r"\d+", str(value or "").strip())
    return match.group(0) if match else ""


def record_doi(record: dict[str, Any]) -> str:
    return clean_doi(record.get("doi") or record.get("DOI"))


def record_pmid(record: dict[str, Any]) -> str:
    return clean_pmid(record.get("pmid") or record.get("PMID") or record.get("pubmed_id"))


def stable_evidence_id(record: dict[str, Any]) -> str:
    """DOI-first identity, matching literature-manager / easyscholar_stable_evidence_id."""
    doi = record_doi(record)
    if doi:
        return f"doi:{doi}"
    pmid = record_pmid(record)
    if pmid:
        return f"pmid:{pmid}"
    source = re.sub(r"[^a-z0-9]+", "-", str(record.get("source") or "source").strip().lower()).strip("-") or "source"
    source_id = str(record.get("id") or record.get("source_id") or "").strip()
    if source_id:
        return f"source:{source}:{source_id}"
    title = normalize_title(record.get("title"))
    if title:
        digest = hashlib.sha256(title.encode("utf-8")).hexdigest()
        return f"title-sha256:{digest}"
    raise ValueError("Evidence record has no DOI, PMID, source ID, or usable title")


def record_year(record: dict[str, Any]) -> int | None:
    raw = record.get("year") or record.get("publication_year")
    if isinstance(raw, int):
        return raw
    match = re.search(r"(?:19|20)\d{2}", str(raw or record.get("date") or ""))
    return int(match.group(0)) if match else None


def record_fingerprint(record: dict[str, Any]) -> str:
    """Hash of bibliographic fields, ignoring ranks, scores, and enrichment."""
    payload = {
        "id": stable_evidence_id(record),
        "title": normalize_title(record.get("title")),
        "year": record_year(record),
        "doi": record_doi(record),
        "pmid": record_pmid(record),
        "abstract": compact_space(record.get("abstract")).lower(),
        "journal": normalize_title(record.get("journal") or record.get("publication") or ""),
    }
    encoded = json.dumps(payload, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode("utf-8")
    return hashlib.sha256(encoded).hexdigest()


def _changed_fields(previous: dict[str, Any], current: dict[str, Any]) -> list[str]:
    changed: list[str] = []
    if normalize_title(previous.get("title")) != normalize_title(current.get("title")):
        changed.append("title")
    if record_year(previous) != record_year(current):
        changed.append("year")
    if record_doi(previous) != record_doi(current):
        changed.append("doi")
    if record_pmid(previous) != record_pmid(current):
        changed.append("pmid")
    if compact_space(previous.get("abstract")).lower() != compact_space(current.get("abstract")).lower():
        changed.append("abstract")
    if normalize_title(previous.get("journal") or previous.get("publication") or "") != normalize_title(
        current.get("journal") or current.get("publication") or ""
    ):
        changed.append("journal")
    prev_sources = sorted({str(s) for s in (previous.get("sources") or [previous.get("source")]) if s})
    curr_sources = sorted({str(s) for s in (current.get("sources") or [current.get("source")]) if s})
    if prev_sources != curr_sources:
        changed.append("sources")
    return changed


def index_by_id(records: list[dict[str, Any]]) -> dict[str, dict[str, Any]]:
    indexed: dict[str, dict[str, Any]] = {}
    for record in records:
        try:
            evidence_id = stable_evidence_id(record)
        except ValueError:
            continue
        indexed[evidence_id] = record
    return indexed


def compare_ranked_runs(
    baseline_records: list[dict[str, Any]],
    current_records: list[dict[str, Any]],
) -> dict[str, Any]:
    """Diff two ranked record lists by stable evidence ID."""
    previous = index_by_id(baseline_records)
    current = index_by_id(current_records)
    added: list[str] = []
    updated: list[dict[str, Any]] = []
    unchanged: list[str] = []
    for evidence_id, record in current.items():
        if evidence_id not in previous:
            added.append(evidence_id)
            continue
        fields = _changed_fields(previous[evidence_id], record)
        if fields:
            updated.append({"evidence_id": evidence_id, "changed_fields": fields})
        else:
            unchanged.append(evidence_id)
    dropped = [evidence_id for evidence_id in previous if evidence_id not in current]
    return {
        "added": added,
        "updated": updated,
        "unchanged": unchanged,
        "dropped": dropped,
        "counts": {
            "baseline": len(previous),
            "current": len(current),
            "added": len(added),
            "updated": len(updated),
            "unchanged": len(unchanged),
            "dropped": len(dropped),
        },
    }


def incremental_status(evidence_id: str, delta: dict[str, Any]) -> str:
    if evidence_id in delta["added"]:
        return INCREMENTAL_ADDED
    if evidence_id in {item["evidence_id"] for item in delta["updated"]}:
        return INCREMENTAL_UPDATED
    if evidence_id in delta["unchanged"]:
        return INCREMENTAL_UNCHANGED
    return INCREMENTAL_DROPPED


def copy_enrichment(source: dict[str, Any], target: dict[str, Any]) -> dict[str, Any]:
    """Copy cached enrichment onto an unchanged record when the new run omitted it."""
    merged = dict(target)
    for key in _ENRICHMENT_KEYS:
        if merged.get(key) in (None, {}, []):
            if source.get(key) not in (None, {}, []):
                merged[key] = source[key]
    return merged


def apply_incremental(
    current_records: list[dict[str, Any]],
    baseline_records: list[dict[str, Any]] | None,
) -> tuple[list[dict[str, Any]], dict[str, Any] | None]:
    """Annotate records with `incremental` and copy enrichment for unchanged IDs."""
    if not baseline_records:
        annotated = []
        for record in current_records:
            item = dict(record)
            try:
                item["incremental"] = INCREMENTAL_ADDED
            except Exception:
                item["incremental"] = INCREMENTAL_ADDED
            annotated.append(item)
        return annotated, None

    delta = compare_ranked_runs(baseline_records, current_records)
    previous = index_by_id(baseline_records)
    annotated = []
    for record in current_records:
        item = dict(record)
        try:
            evidence_id = stable_evidence_id(item)
        except ValueError:
            item["incremental"] = INCREMENTAL_ADDED
            annotated.append(item)
            continue
        status = incremental_status(evidence_id, delta)
        item["incremental"] = status
        if status == INCREMENTAL_UNCHANGED and evidence_id in previous:
            item = copy_enrichment(previous[evidence_id], item)
            item["incremental"] = status
        annotated.append(item)
    return annotated, delta


def changed_records(records: list[dict[str, Any]]) -> list[dict[str, Any]]:
    return [record for record in records if record.get("incremental") != INCREMENTAL_UNCHANGED]


def word_boundary_match(haystack: str, term: str) -> bool:
    """True if `term` occurs as a phrase with token boundaries, or as a substring for CJK."""
    if not haystack or not term:
        return False
    if re.search(r"[\u4e00-\u9fff]", term):
        return term in haystack
    pattern = r"(?<![A-Za-z0-9])" + re.escape(term) + r"(?![A-Za-z0-9])"
    return re.search(pattern, haystack, flags=re.IGNORECASE) is not None


def relevance_breakdown(record: dict[str, Any], terms: list[str]) -> dict[str, Any]:
    """Transparent 0–1 relevance, independent of the existing additive `score`.

    Each ranking term can contribute up to 1.0 (title phrase 1.0, abstract 0.5,
    MeSH 0.35). The final score is the mean across terms, so a paper that
    matches every term in the title scores 1.0, and one that matches nothing
    scores 0.0. Substring hits that are not token-bounded (for example `ion`
    inside `criterion`) do not count.
    """
    title = str(record.get("title") or "")
    abstract = str(record.get("abstract") or "")
    mesh = " ".join(record.get("mesh_terms") or [])
    reasons: list[str] = []
    if not terms:
        return {"relevance_score": 0.0, "relevance_reasons": ["no ranking terms"]}
    total = 0.0
    for term in terms:
        cleaned = compact_space(term)
        if not cleaned:
            continue
        points = 0.0
        if word_boundary_match(title, cleaned):
            points = 1.0
            reasons.append(f"title phrase '{cleaned}'")
        elif word_boundary_match(abstract, cleaned):
            points = 0.5
            reasons.append(f"abstract phrase '{cleaned}'")
        if mesh and word_boundary_match(mesh, cleaned):
            points = max(points, 0.35)
            reasons.append(f"MeSH phrase '{cleaned}'")
        total += points
    usable = len([term for term in terms if compact_space(term)])
    score = round(total / usable, 3) if usable else 0.0
    return {
        "relevance_score": min(1.0, score),
        "relevance_reasons": reasons or ["no ranking term matched as a phrase"],
    }


def attach_relevance(record: dict[str, Any], terms: list[str]) -> dict[str, Any]:
    item = dict(record)
    item.update(relevance_breakdown(item, terms))
    return item


# --- identity verification -------------------------------------------------


def _parse_esummary(payload: dict[str, Any], pmid: str) -> dict[str, Any] | None:
    result = payload.get("result") if isinstance(payload, dict) else None
    if not isinstance(result, dict):
        return None
    entry = result.get(str(pmid))
    if not isinstance(entry, dict):
        return None
    doi = ""
    for item in entry.get("articleids") or []:
        if isinstance(item, dict) and str(item.get("idtype") or "").lower() in {"doi"}:
            doi = clean_doi(item.get("value"))
            break
    year = record_year({"year": entry.get("pubdate") or entry.get("sortpubdate") or entry.get("epubdate")})
    authors = []
    for author in entry.get("authors") or []:
        if isinstance(author, dict) and author.get("name"):
            authors.append(str(author["name"]))
    return {
        "pmid": str(pmid),
        "title": compact_space(entry.get("title")),
        "year": year,
        "doi": doi,
        "authors": authors,
        "source": "pubmed-esummary",
    }


def fetch_pubmed_summaries(
    pmids: list[str],
    request_text: RequestText,
    *,
    api_key: str | None = None,
    interval: float = 0.4,
) -> dict[str, dict[str, Any]]:
    found: dict[str, dict[str, Any]] = {}
    unique = list(dict.fromkeys(p for p in pmids if p))
    for start in range(0, len(unique), 100):
        batch = unique[start : start + 100]
        params: dict[str, Any] = {"db": "pubmed", "id": ",".join(batch), "retmode": "json"}
        if api_key:
            params["api_key"] = api_key
        url = f"{NCBI_EUTILS}/esummary.fcgi?{urllib.parse.urlencode(params)}"
        try:
            payload = json.loads(request_text(url, "pubmed", interval))
        except Exception:
            continue
        for pmid in batch:
            parsed = _parse_esummary(payload, pmid)
            if parsed:
                found[pmid] = parsed
    return found


def fetch_idconv(
    identifiers: list[str],
    request_text: RequestText,
    *,
    interval: float = 0.4,
) -> list[dict[str, Any]]:
    records: list[dict[str, Any]] = []
    unique = list(dict.fromkeys(i for i in identifiers if i))
    for start in range(0, len(unique), 50):
        batch = unique[start : start + 50]
        params = {"ids": ",".join(batch), "format": "json"}
        url = f"{NCBI_IDCONV}?{urllib.parse.urlencode(params)}"
        try:
            payload = json.loads(request_text(url, "pubmed", interval))
        except Exception:
            continue
        for item in payload.get("records") or []:
            if isinstance(item, dict):
                records.append(item)
    return records


def fetch_crossref_work(
    doi: str,
    request_text: RequestText,
    *,
    interval: float = 0.5,
) -> dict[str, Any] | None:
    doi = clean_doi(doi)
    if not doi:
        return None
    url = f"{CROSSREF_WORKS}/{urllib.parse.quote(doi, safe='')}"
    try:
        payload = json.loads(request_text(url, "crossref", interval))
    except Exception:
        return None
    message = payload.get("message") if isinstance(payload, dict) else None
    if not isinstance(message, dict):
        return None
    titles = message.get("title") or []
    title = titles[0] if titles else ""
    issued = message.get("issued") or message.get("published-print") or message.get("published-online") or {}
    parts = issued.get("date-parts") if isinstance(issued, dict) else None
    year = None
    if isinstance(parts, list) and parts and isinstance(parts[0], list) and parts[0]:
        try:
            year = int(parts[0][0])
        except (TypeError, ValueError):
            year = None
    authors = []
    for author in message.get("author") or []:
        if isinstance(author, dict):
            family = compact_space(author.get("family"))
            if family:
                authors.append(family)
    pmid = ""
    for alt in message.get("alternative-id") or []:
        if clean_pmid(alt) == str(alt).strip():
            pmid = clean_pmid(alt)
    return {"doi": doi, "title": compact_space(title), "year": year, "authors": authors, "pmid": pmid, "source": "crossref"}


def _years_agree(left: int | None, right: int | None) -> bool:
    if left is None or right is None:
        return True
    return abs(left - right) <= 1


def _lookup_doi(doi: str, idconv: list[dict[str, Any]]) -> dict[str, Any] | None:
    target = clean_doi(doi)
    for item in idconv:
        if clean_doi(item.get("doi")) == target:
            return item
    return None


def _lookup_pmid(pmid: str, idconv: list[dict[str, Any]]) -> dict[str, Any] | None:
    for item in idconv:
        if clean_pmid(item.get("pmid")) == pmid:
            return item
    return None


def _idconv_alive(item: dict[str, Any] | None) -> bool:
    if not item:
        return False
    if str(item.get("status") or "").lower() == "error":
        return False
    # NCBI uses live=false for withdrawn / invalid IDs when present.
    if item.get("live") is False:
        return False
    return bool(item.get("doi") or item.get("pmid") or item.get("pmcid"))


def verify_record(
    record: dict[str, Any],
    *,
    summaries: dict[str, dict[str, Any]],
    idconv: list[dict[str, Any]],
    crossref: dict[str, dict[str, Any]],
) -> dict[str, Any]:
    """Compare a record's DOI/PMID and title/year against public registries."""
    doi = record_doi(record)
    pmid = record_pmid(record)
    title = record.get("title")
    year = record_year(record)
    issues: list[str] = []
    doi_status = STATUS_UNCHECKED
    pmid_status = STATUS_UNCHECKED
    registry_doi = ""
    registry_pmid = ""
    registry_title = ""
    registry_year: int | None = None

    if pmid:
        summary = summaries.get(pmid)
        conv = _lookup_pmid(pmid, idconv)
        if summary:
            registry_title = summary.get("title") or registry_title
            registry_year = summary.get("year") if summary.get("year") is not None else registry_year
            registry_pmid = pmid
            registry_doi = summary.get("doi") or registry_doi
            if titles_agree(title, summary.get("title")) and _years_agree(year, summary.get("year")):
                pmid_status = STATUS_VERIFIED
            else:
                pmid_status = STATUS_MISMATCH
                if not titles_agree(title, summary.get("title")):
                    issues.append("PubMed title does not match this record")
                if not _years_agree(year, summary.get("year")):
                    issues.append("PubMed year does not match this record")
        elif conv is not None and not _idconv_alive(conv):
            pmid_status = STATUS_NOT_FOUND
            issues.append("PMID was not found in NCBI ID Converter")
        elif conv is None and pmid not in summaries:
            # esummary omitted the id (invalid or request failed)
            if idconv or summaries:
                pmid_status = STATUS_NOT_FOUND
                issues.append("PMID was not found in PubMed")
            else:
                pmid_status = STATUS_UNCHECKED
                issues.append("PMID could not be checked (network or empty lookup)")
        else:
            pmid_status = STATUS_PARTIAL
            if conv and conv.get("doi"):
                registry_doi = clean_doi(conv.get("doi"))

    if doi:
        # A PubMed summary that already carries this DOI and agrees on title/year
        # also verifies the DOI, so we do not demand a second Crossref call.
        if pmid and summaries.get(pmid):
            summary = summaries[pmid]
            if clean_doi(summary.get("doi")) == doi and titles_agree(title, summary.get("title")) and _years_agree(year, summary.get("year")):
                doi_status = STATUS_VERIFIED
                registry_doi = doi
        conv = _lookup_doi(doi, idconv)
        work = crossref.get(doi)
        if doi_status == STATUS_VERIFIED and not work:
            pass
        elif work:
            registry_title = registry_title or work.get("title") or ""
            if registry_year is None:
                registry_year = work.get("year")
            registry_doi = doi
            if work.get("pmid"):
                registry_pmid = registry_pmid or str(work.get("pmid"))
            if titles_agree(title, work.get("title")) and _years_agree(year, work.get("year")):
                doi_status = STATUS_VERIFIED
            else:
                doi_status = STATUS_MISMATCH
                if not titles_agree(title, work.get("title")):
                    issues.append("Crossref title does not match this record")
                if not _years_agree(year, work.get("year")):
                    issues.append("Crossref year does not match this record")
        elif conv is not None and not _idconv_alive(conv):
            doi_status = STATUS_NOT_FOUND
            issues.append("DOI was not found in NCBI ID Converter")
        elif conv and _idconv_alive(conv):
            registry_doi = doi
            if conv.get("pmid"):
                registry_pmid = registry_pmid or clean_pmid(conv.get("pmid"))
            # ID exists; title checked only if we have a summary or Crossref work.
            if pmid and summaries.get(pmid) and clean_doi(summaries[pmid].get("doi")) in {"", doi}:
                doi_status = pmid_status if pmid_status == STATUS_VERIFIED else STATUS_PARTIAL
            else:
                doi_status = STATUS_PARTIAL
        elif work is None and conv is None:
            if crossref or idconv:
                doi_status = STATUS_NOT_FOUND
                issues.append("DOI was not found in Crossref or NCBI")
            else:
                doi_status = STATUS_UNCHECKED
                issues.append("DOI could not be checked (network or empty lookup)")

    # DOI and PMID on the same record must refer to the same work.
    if doi and pmid and registry_doi and registry_pmid:
        if clean_doi(registry_doi) != doi and registry_doi:
            # summary/idconv returned a different DOI for this PMID
            if clean_doi(registry_doi) and clean_doi(registry_doi) != doi:
                issues.append("PMID and DOI resolve to different works")
                if pmid_status == STATUS_VERIFIED:
                    pmid_status = STATUS_MISMATCH
                if doi_status == STATUS_VERIFIED:
                    doi_status = STATUS_MISMATCH
    if doi and pmid:
        pmid_conv = _lookup_pmid(pmid, idconv)
        doi_conv = _lookup_doi(doi, idconv)
        mapped_doi = clean_doi((pmid_conv or {}).get("doi") or (summaries.get(pmid) or {}).get("doi"))
        mapped_pmid = clean_pmid((doi_conv or {}).get("pmid") or (crossref.get(doi) or {}).get("pmid"))
        if mapped_doi and mapped_doi != doi:
            issues.append("PMID is registered to a different DOI")
            pmid_status = STATUS_MISMATCH
            doi_status = STATUS_MISMATCH
        if mapped_pmid and mapped_pmid != pmid:
            issues.append("DOI is registered to a different PMID")
            pmid_status = STATUS_MISMATCH
            doi_status = STATUS_MISMATCH

    checked = []
    if doi:
        checked.append("doi")
    if pmid:
        checked.append("pmid")
    checked_statuses = ([doi_status] if doi else []) + ([pmid_status] if pmid else [])
    if not checked:
        overall = STATUS_UNCHECKED
        issues.append("record has no DOI or PMID to verify")
    elif STATUS_MISMATCH in checked_statuses:
        overall = STATUS_MISMATCH
    elif STATUS_NOT_FOUND in checked_statuses and STATUS_VERIFIED in checked_statuses:
        # One ID checks out and the other does not exist: treat as a clash.
        overall = STATUS_MISMATCH
        issues.append("one identifier verified but the other was not found")
    elif checked_statuses and all(status == STATUS_VERIFIED for status in checked_statuses):
        overall = STATUS_VERIFIED
    elif STATUS_NOT_FOUND in checked_statuses and all(
        status in {STATUS_NOT_FOUND, STATUS_UNCHECKED} for status in checked_statuses
    ):
        overall = STATUS_NOT_FOUND
    elif any(status in {STATUS_VERIFIED, STATUS_PARTIAL} for status in checked_statuses):
        overall = STATUS_PARTIAL
    else:
        overall = STATUS_UNCHECKED

    return {
        "status": overall,
        "doi": {"value": doi or None, "status": doi_status if doi else STATUS_UNCHECKED},
        "pmid": {"value": pmid or None, "status": pmid_status if pmid else STATUS_UNCHECKED},
        "registry_title": registry_title or None,
        "registry_year": registry_year,
        "issues": list(dict.fromkeys(issues)),
        "checked": checked,
    }


def verify_records(
    records: list[dict[str, Any]],
    request_text: RequestText,
    *,
    api_key: str | None = None,
    check_crossref: bool = True,
    cache: dict[str, Any] | None = None,
) -> tuple[list[dict[str, Any]], dict[str, Any]]:
    """Verify every record. Network failures leave status as unchecked, never abort the run."""
    dois = [record_doi(r) for r in records if record_doi(r)]
    pmids = [record_pmid(r) for r in records if record_pmid(r)]
    idconv_ids = list(dict.fromkeys([*dois, *pmids]))
    cache = cache if cache is not None else {}
    summaries = dict(cache.get("summaries") or {})
    idconv = list(cache.get("idconv") or [])
    crossref = dict(cache.get("crossref") or {})

    missing_pmids = [p for p in pmids if p not in summaries]
    if missing_pmids:
        try:
            summaries.update(fetch_pubmed_summaries(missing_pmids, request_text, api_key=api_key))
        except Exception as exc:
            print(f"WARNING: PubMed esummary failed ({exc}); those PMIDs stay unchecked.", flush=True)
    existing_ids = {clean_doi(item.get("doi")) for item in idconv} | {clean_pmid(item.get("pmid")) for item in idconv}
    missing_ids = [i for i in idconv_ids if clean_doi(i) not in existing_ids and i not in existing_ids]
    if missing_ids:
        try:
            idconv.extend(fetch_idconv(missing_ids, request_text))
        except Exception as exc:
            print(f"WARNING: NCBI ID Converter failed ({exc}).", flush=True)
    if check_crossref:
        for doi in dois:
            if doi in crossref:
                continue
            # Skip Crossref when PubMed already confirmed the same DOI+title.
            pmid = next((record_pmid(r) for r in records if record_doi(r) == doi and record_pmid(r)), "")
            summary = summaries.get(pmid) if pmid else None
            if summary and clean_doi(summary.get("doi")) == doi and titles_agree(
                next((r.get("title") for r in records if record_doi(r) == doi), ""), summary.get("title")
            ):
                continue
            try:
                work = fetch_crossref_work(doi, request_text)
            except Exception:
                work = None
            if work:
                crossref[doi] = work
            else:
                # Remember the miss so a retry in the same process does not hammer Crossref.
                crossref.setdefault(doi, {})

    annotated: list[dict[str, Any]] = []
    counts = {
        STATUS_VERIFIED: 0,
        STATUS_PARTIAL: 0,
        STATUS_MISMATCH: 0,
        STATUS_NOT_FOUND: 0,
        STATUS_UNCHECKED: 0,
    }
    for record in records:
        item = dict(record)
        identity = verify_record(item, summaries=summaries, idconv=idconv, crossref={k: v for k, v in crossref.items() if v})
        item["identity"] = identity
        counts[identity["status"]] = counts.get(identity["status"], 0) + 1
        annotated.append(item)

    summary = {
        "counts": counts,
        "checked": sum(counts[k] for k in (STATUS_VERIFIED, STATUS_PARTIAL, STATUS_MISMATCH, STATUS_NOT_FOUND)),
        "total": len(records),
    }
    cache.update({"summaries": summaries, "idconv": idconv, "crossref": {k: v for k, v in crossref.items() if v}})
    return annotated, summary


MISMATCH_PENALTY = 8.0


def apply_identity_penalty(record: dict[str, Any]) -> dict[str, Any]:
    """Push mismatch / not-found records down the ranking without touching verified ones."""
    item = dict(record)
    status = (item.get("identity") or {}).get("status")
    if status in {STATUS_MISMATCH, STATUS_NOT_FOUND}:
        try:
            score = float(item.get("score") or 0)
        except (TypeError, ValueError):
            score = 0.0
        item["score"] = round(score - MISMATCH_PENALTY, 2)
        reasons = list(item.get("score_reasons") or [])
        reasons.append(f"identity {status} penalty: -{MISMATCH_PENALTY:g}")
        item["score_reasons"] = reasons
    return item


def sort_ranked(records: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Score first, then relevance, then year. Reassigns `rank` from 1."""
    def key(item: dict[str, Any]) -> tuple[float, float, int]:
        try:
            score = float(item.get("score") or 0)
        except (TypeError, ValueError):
            score = 0.0
        try:
            relevance = float(item.get("relevance_score") or 0)
        except (TypeError, ValueError):
            relevance = 0.0
        year = record_year(item) or 0
        return (score, relevance, year)

    ordered = sorted(records, key=key, reverse=True)
    for index, item in enumerate(ordered, start=1):
        item["rank"] = index
    return ordered
