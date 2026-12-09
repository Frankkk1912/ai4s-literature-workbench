#!/usr/bin/env python3
"""PubMed/OpenAlex/arXiv/WoS literature search helper for literature-research."""

from __future__ import annotations

import argparse
import csv
import datetime as dt
import hashlib
import json
import os
import re
import shlex
import sys
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request
import unicodedata
import xml.etree.ElementTree as ET
from pathlib import Path
from typing import Any

try:
    import fcntl
except ImportError:  # pragma: no cover - non-POSIX fallback
    fcntl = None

# Shared TLS trust (system certs, custom CA env vars, explicit insecure).
# Lives next to this script; the literature-manager script imports it too.
try:
    import workbench_tls
except ImportError as exc:  # pragma: no cover - exercised via subprocess -I
    raise SystemExit(
        "Missing sibling module workbench_tls. "
        "Run via: uv run literature-research/scripts/literature_search.py ..."
    ) from exc
from journal_matching import journal_name_key

sanitize_url = workbench_tls.sanitize_url
import search_quality

try:
    import msvcrt
except ImportError:  # pragma: no cover - non-Windows fallback
    msvcrt = None


def is_windows_platform(platform: str | None = None) -> bool:
    return (platform or sys.platform).lower().startswith("win")


def is_darwin_platform(platform: str | None = None) -> bool:
    return (platform or sys.platform).lower().startswith("darwin")


def _path_env(
    env: dict[str, str] | os._Environ[str] | None,
    home: Path | None,
) -> tuple[dict[str, str] | os._Environ[str], Path]:
    return (env if env is not None else os.environ), (home or Path.home())


def _dedupe_paths(paths: list[Path]) -> list[Path]:
    unique: list[Path] = []
    seen: set[Path] = set()
    for path in paths:
        if path in seen:
            continue
        seen.add(path)
        unique.append(path)
    return unique


def default_config_path(
    platform: str | None = None,
    env: dict[str, str] | os._Environ[str] | None = None,
    home: Path | None = None,
) -> Path:
    """Private academic-research.json next to the Zotero env file."""
    environment, user_home = _path_env(env, home)
    if is_windows_platform(platform):
        local_app_data = Path(environment.get("LOCALAPPDATA") or user_home / "AppData" / "Local")
        return local_app_data / "ai4s-literature-workbench" / "academic-research.json"
    if is_darwin_platform(platform):
        return user_home / "Library" / "Application Support" / "ai4s-literature-workbench" / "academic-research.json"
    config_home = Path(environment.get("XDG_CONFIG_HOME") or user_home / ".config")
    return config_home / "ai4s-literature-workbench" / "academic-research.json"


def legacy_config_paths(
    platform: str | None = None,
    env: dict[str, str] | os._Environ[str] | None = None,
    home: Path | None = None,
) -> list[Path]:
    """Older frank-ai4s locations, still read when the workbench file is absent."""
    environment, user_home = _path_env(env, home)
    paths = [user_home / ".config" / "frank-ai4s" / "academic-research.json"]
    if is_windows_platform(platform):
        local_app_data = Path(environment.get("LOCALAPPDATA") or user_home / "AppData" / "Local")
        paths.append(local_app_data / "frank-ai4s" / "academic-research.json")
    xdg = environment.get("XDG_CONFIG_HOME")
    if xdg and not is_windows_platform(platform):
        paths.append(Path(xdg) / "frank-ai4s" / "academic-research.json")
    return _dedupe_paths(paths)


def default_easyscholar_cache_path(
    platform: str | None = None,
    env: dict[str, str] | os._Environ[str] | None = None,
    home: Path | None = None,
) -> Path:
    environment, user_home = _path_env(env, home)
    if is_windows_platform(platform):
        local_app_data = Path(environment.get("LOCALAPPDATA") or user_home / "AppData" / "Local")
        return local_app_data / "ai4s-literature-workbench" / "cache" / "easyscholar_journal_ranks.json"
    if is_darwin_platform(platform):
        return user_home / "Library" / "Caches" / "ai4s-literature-workbench" / "easyscholar_journal_ranks.json"
    cache_home = Path(environment.get("XDG_CACHE_HOME") or user_home / ".cache")
    return cache_home / "ai4s-literature-workbench" / "easyscholar_journal_ranks.json"


def legacy_easyscholar_cache_paths(
    platform: str | None = None,
    env: dict[str, str] | os._Environ[str] | None = None,
    home: Path | None = None,
) -> list[Path]:
    environment, user_home = _path_env(env, home)
    paths = [user_home / ".cache" / "frank-ai4s" / "easyscholar_journal_ranks.json"]
    if is_windows_platform(platform):
        local_app_data = Path(environment.get("LOCALAPPDATA") or user_home / "AppData" / "Local")
        paths.append(local_app_data / "frank-ai4s" / "cache" / "easyscholar_journal_ranks.json")
    xdg = environment.get("XDG_CACHE_HOME")
    if xdg and not is_windows_platform(platform):
        paths.append(Path(xdg) / "frank-ai4s" / "easyscholar_journal_ranks.json")
    return _dedupe_paths(paths)


CONFIG_PATH = default_config_path()
USER_AGENT = "FrankAI4S/literature-research (literature_search.py)"
NCBI_BASE = "https://eutils.ncbi.nlm.nih.gov/entrez/eutils"
ARXIV_BASE = "https://export.arxiv.org/api/query"
OPENALEX_BASE = "https://api.openalex.org/works"
OPENALEX_PAGE_SIZE = 100
LIMITATIONS_PENDING = "待补"
SOURCE_DISPLAY = {
    "pubmed": "PubMed",
    "openalex": "OpenAlex",
    "arxiv": "arXiv",
    "wos": "Web of Science",
    "web-of-science": "Web of Science",
    "web-of-science-official-export": "Web of Science",
}
_SOURCE_RANK = {
    "pubmed": 0,
    "wos": 1,
    "web-of-science": 1,
    "web-of-science-official-export": 1,
    "openalex": 2,
    "arxiv": 3,
}
DEFAULT_JOURNAL_METRICS = Path(__file__).resolve().parent.parent / "references" / "jcr_journals_2025.csv"
EASYSCHOLAR_BASE = "https://www.easyscholar.cc/open/getPublicationRank"
DEFAULT_EASYSCHOLAR_CACHE = default_easyscholar_cache_path()
STOPWORDS = {
    "about",
    "and",
    "are",
    "between",
    "for",
    "from",
    "how",
    "in",
    "into",
    "last",
    "of",
    "on",
    "past",
    "recent",
    "role",
    "the",
    "to",
    "what",
    "with",
    "year",
    "years",
}

DATABASE_ROUTES: dict[str, dict[str, Any]] = {
    "pubmed": {
        "display_name": "PubMed",
        "aliases": ["pubmed", "ncbi", "pmid", "medline"],
        "access_mode": "api-first",
        "primary_tool": "search-pubmed",
        "requires_web_access": False,
        "pattern_reference": "references/database-patterns/pubmed.md",
        "start_url": "https://pubmed.ncbi.nlm.nih.gov/",
        "expected_evidence": [
            "query plan JSON",
            "PubMed records JSON from search-pubmed",
            "ranked JSON/CSV after merge-rank",
        ],
        "warnings": [
            "Always pass --limit and report that capped retrieval is not exhaustive.",
            "Do not browse PubMed. The E-utilities record is the evidence.",
        ],
    },
    "openalex": {
        "display_name": "OpenAlex",
        "aliases": ["openalex", "openalex.org"],
        "access_mode": "api-first",
        "primary_tool": "search-openalex",
        "requires_web_access": False,
        "pattern_reference": "references/database-patterns/openalex.md",
        "start_url": "https://openalex.org/",
        "expected_evidence": [
            "query plan JSON with the exact openalex_query",
            "OpenAlex records JSON from search-openalex",
            "ranked JSON/CSV after merge-rank with PubMed",
        ],
        "warnings": [
            "Requires a free OpenAlex API key (OPENALEX_API_KEY). Review enables OpenAlex only when that key is configured.",
            "Always pass --limit. Capped retrieval is not exhaustive.",
            "Deduplicate against PubMed by DOI and PMID before ranking.",
        ],
    },
    "arxiv": {
        "display_name": "arXiv",
        "aliases": ["arxiv", "arxiv.org", "preprint"],
        "access_mode": "api-first",
        "primary_tool": "search-arxiv",
        "requires_web_access": False,
        "pattern_reference": "references/database-patterns/arxiv.md",
        "start_url": "https://arxiv.org/search/",
        "expected_evidence": [
            "query plan JSON",
            "arXiv records JSON from search-arxiv",
            "ranked JSON/CSV after merge-rank",
        ],
        "warnings": [
            "Treat arXiv records as preprints unless peer-review status is separately verified.",
            "Use compact keyword queries; arXiv is weaker for biomedical Boolean expansion.",
        ],
    },
    "web-of-science": {
        "display_name": "Web of Science",
        "aliases": ["web of science", "wos", "clarivate", "webofscience.com"],
        "access_mode": "user-supplied-official-export",
        "primary_tool": "import-wos-export",
        "requires_web_access": False,
        "pattern_reference": "references/database-patterns/webofscience.md",
        "expected_evidence": [
            "query plan JSON with wos_query",
            "official WoS CSV/TSV export the user downloaded, kept outside the repository",
            "normalized WoS records JSON from import-wos-export",
            "ranked JSON/CSV after merge-rank",
        ],
        "warnings": [
            "The agent cannot browse Web of Science. Ask the user for an official CSV/TSV export they downloaded.",
            "Do not scrape WoS, drive a browser, or work around login, CAPTCHA, or export limits.",
            "Keep the export file outside the repository.",
        ],
    },
}


class RateLimitError(RuntimeError):
    """Raised when an API returns HTTP 429."""


class RateLimiter:
    """Cross-platform file-lock rate limiter.

    POSIX: uses fcntl.flock for cross-process coordination.
    Windows: uses msvcrt.locking for cross-process coordination.
    Fallback: uncoordinated sleep (when neither is available).
    """

    def __init__(self, name: str, min_interval: float) -> None:
        self.name = re.sub(r"[^A-Za-z0-9_.-]+", "_", name)
        self.min_interval = min_interval
        root = Path(tempfile.gettempdir()) / "frank_ai4s_rate_limits"
        root.mkdir(parents=True, exist_ok=True)
        self.path = root / f"{self.name}.lock"

    def wait(self) -> None:
        if self.min_interval <= 0:
            return
        if fcntl is not None:
            self._wait_posix()
        elif msvcrt is not None:
            self._wait_windows()
        else:
            time.sleep(self.min_interval)

    def _wait_posix(self) -> None:
        # wait() calls this only when fcntl exists; the assert states that contract.
        assert fcntl is not None
        with self.path.open("a+", encoding="utf-8") as handle:
            fcntl.flock(handle.fileno(), fcntl.LOCK_EX)
            try:
                now = self._compute_and_write(handle)
            finally:
                fcntl.flock(handle.fileno(), fcntl.LOCK_UN)

    def _wait_windows(self) -> None:
        # msvcrt.locking works on files opened in binary mode. The stub is
        # Windows-only, so the alias keeps cross-platform checks quiet.
        msvc: Any = msvcrt
        self.path.touch(exist_ok=True)
        with self.path.open("r+b") as handle:
            # Spin until we acquire the lock (bounded retries)
            for _ in range(200):
                try:
                    msvc.locking(handle.fileno(), msvc.LK_NBLCK, 1)
                    break
                except OSError:
                    time.sleep(0.02)
            else:
                # Fallback: proceed without lock rather than hang
                time.sleep(self.min_interval)
                return
            try:
                now = self._compute_and_write(handle)
            finally:
                try:
                    msvc.locking(handle.fileno(), msvc.LK_UNLCK, 1)
                except OSError:
                    pass

    def _compute_and_write(self, handle: Any) -> float:
        """Read last timestamp, sleep if needed, write current timestamp."""
        handle.seek(0)
        raw = handle.read().strip()
        now = time.monotonic()
        try:
            last = float(raw) if raw else 0.0
        except ValueError:
            last = 0.0
        if 0 < last <= now:
            delay = self.min_interval - (now - last)
            if delay > 0:
                time.sleep(delay)
                now = time.monotonic()
        handle.seek(0)
        handle.truncate()
        handle.write(f"{now:.6f}".encode() if "b" in getattr(handle, "mode", "") else f"{now:.6f}")
        handle.flush()
        return now


def request_text(url: str, rate_name: str, min_interval: float, retries: int = 3) -> str:
    limiter = RateLimiter(rate_name, min_interval)
    headers = {"User-Agent": USER_AGENT}
    for attempt in range(retries + 1):
        limiter.wait()
        try:
            req = urllib.request.Request(url, headers=headers)
            with workbench_tls.open_url(req, timeout=45) as response:
                charset = response.headers.get_content_charset() or "utf-8"
                return response.read().decode(charset, errors="replace")
        except urllib.error.HTTPError as exc:
            body = exc.read().decode("utf-8", errors="replace")
            safe_url = sanitize_url(url)
            if exc.code == 429:
                raise RateLimitError(f"HTTP 429 rate limit from {safe_url}") from exc
            if 500 <= exc.code < 600 and attempt < retries:
                delay = 2**attempt
                print(f"Transient HTTP {exc.code}; retrying in {delay}s: {safe_url}", file=sys.stderr)
                time.sleep(delay)
                continue
            raise RuntimeError(f"HTTP {exc.code} from {safe_url}: {body[:1000]}") from exc
        except urllib.error.URLError as exc:
            safe_url = sanitize_url(url)
            error_class, description = workbench_tls.classify_network_error(exc)
            if error_class == "tls":
                # Certificate failures do not fix themselves; retrying just hides
                # the real message for three rounds. Fail now, with the fix.
                raise RuntimeError(f"Request to {safe_url} failed: {description}") from exc
            if attempt < retries:
                delay = 2**attempt
                print(f"Network error ({error_class}); retrying in {delay}s: {safe_url}", file=sys.stderr)
                time.sleep(delay)
                continue
            raise RuntimeError(f"Network error ({error_class}) from {safe_url}: {description}") from exc
    raise RuntimeError(f"Request failed after retries: {sanitize_url(url)}")


def write_json(path: str | Path, data: Any) -> None:
    target = Path(path)
    target.parent.mkdir(parents=True, exist_ok=True)
    with target.open("w", encoding="utf-8") as handle:
        json.dump(data, handle, ensure_ascii=False, indent=2)
        handle.write("\n")


def load_json(path: str | Path) -> Any:
    with Path(path).open("r", encoding="utf-8") as handle:
        try:
            return json.load(handle)
        except json.JSONDecodeError as exc:
            raise RuntimeError(f"{path} is not valid JSON: {exc}") from exc


def load_config(path: Path | None = None) -> dict[str, Any]:
    if path is not None:
        target: Path | None = path
    else:
        target = next((candidate for candidate in [CONFIG_PATH, *legacy_config_paths()] if candidate.exists()), None)
    if target is None or not target.exists():
        return {}
    with target.open("r", encoding="utf-8") as handle:
        try:
            return json.load(handle)
        except json.JSONDecodeError as exc:
            raise RuntimeError(f"{target} is not valid JSON: {exc}") from exc


def current_date() -> str:
    return dt.date.today().isoformat()


def compact_space(value: str) -> str:
    return re.sub(r"\s+", " ", value or "").strip()


def text_of(node: ET.Element | None) -> str:
    if node is None:
        return ""
    return compact_space(" ".join(node.itertext()))


def _current_year() -> int:
    """Return the current year. Patchable for testing."""
    return dt.date.today().year


def detect_year_range(query: str) -> dict[str, int] | None:
    now = _current_year()
    match = re.search(r"(?:past|last)\s+(\d{1,2})\s+years?", query, re.I)
    if match:
        years = int(match.group(1))
        return {"start_year": now - years + 1, "end_year": now}
    match = re.search(r"(?:过去|近)\s*([一二三四五六七八九十\d]{1,3})\s*年", query)
    if match:
        years = chinese_or_int(match.group(1))
        if years:
            return {"start_year": now - years + 1, "end_year": now}
    match = re.search(r"(20\d{2}|19\d{2})\s*[-–]\s*(20\d{2}|19\d{2})", query)
    if match:
        return {"start_year": int(match.group(1)), "end_year": int(match.group(2))}
    return None


def chinese_or_int(value: str) -> int | None:
    if value.isdigit():
        return int(value)
    digits = {"一": 1, "二": 2, "三": 3, "四": 4, "五": 5, "六": 6, "七": 7, "八": 8, "九": 9}
    if value == "十":
        return 10
    if value.startswith("十"):
        return 10 + digits.get(value[-1], 0)
    if value.endswith("十"):
        return digits.get(value[0], 0) * 10
    if "十" in value:
        left, right = value.split("十", 1)
        return digits.get(left, 1) * 10 + digits.get(right, 0)
    return digits.get(value)


def extract_candidate_terms(query: str) -> list[str]:
    """Extract candidate search terms from a natural-language query.

    Captures both ASCII identifiers (gene/protein names, acronyms) and
    CJK continuous runs (Chinese biomedical terms). This is a naive
    extraction; use ``expand-query`` for LLM-assisted domain expansion.
    """
    terms: list[str] = []
    # ASCII tokens: gene names, acronyms, identifiers (e.g. EXAMPLE-GENE, COVID-19)
    for token in re.findall(r"[A-Za-z][A-Za-z0-9-]{1,}", query):
        if token.lower() not in STOPWORDS and token not in terms:
            terms.append(token)
    # CJK tokens: Chinese biomedical terms (e.g. 心血管疾病, 心肌病)
    # Split CJK runs by ASCII characters, digits, and common delimiters
    for token in re.findall(r"[一-鿿]+", query):
        if token not in terms:
            terms.append(token)
    return terms


def command_config(args: argparse.Namespace) -> None:
    # Copy an older frank-ai4s file into the workbench directory on an explicit
    # config command. Reads elsewhere fall back without writing.
    if CONFIG_PATH == default_config_path() and not CONFIG_PATH.exists():
        for legacy in legacy_config_paths():
            if legacy != CONFIG_PATH and legacy.exists():
                write_json(CONFIG_PATH, load_config(legacy))
                break
    CONFIG_PATH.parent.mkdir(parents=True, exist_ok=True)

    set_keys = [
        ("pubmed_api_key", getattr(args, "set_pubmed_api_key", None)),
        # Retained for backward compatibility but intentionally hidden from
        # first-run onboarding and default status output.
        ("s2_api_key", getattr(args, "set_s2_api_key", None)),
        ("easyscholar_secret_key", getattr(args, "set_easyscholar_key", None)),
        ("openalex_api_key", getattr(args, "set_openalex_api_key", None)),
    ]
    any_key_set = False
    for config_key, value in set_keys:
        if value is None:
            continue
        config = load_config()
        if value:
            config[config_key] = value
        else:
            config.pop(config_key, None)
        write_json(CONFIG_PATH, config)
        if not is_windows_platform():
            CONFIG_PATH.chmod(0o600)
        any_key_set = True
        print(f"Updated {config_key} in {CONFIG_PATH}")

    if args.init:
        if not CONFIG_PATH.exists():
            write_json(
                CONFIG_PATH,
                {
                    "pubmed_api_key": "",
                    "easyscholar_secret_key": "",
                    "openalex_api_key": "",
                    "email": "",
                },
            )
            if not is_windows_platform():
                CONFIG_PATH.chmod(0o600)
            print(f"Created config template: {CONFIG_PATH}")
        else:
            print(f"Config already exists: {CONFIG_PATH}")

    if args.show or (not args.init and not any_key_set):
        config = load_config()
        has_pubmed = bool(config.get("pubmed_api_key") or os.environ.get("PUBMED_API_KEY"))
        has_easyscholar = bool(
            config.get("easyscholar_secret_key") or os.environ.get("EASYSCHOLAR_SECRET_KEY")
        )
        has_openalex = bool(config.get("openalex_api_key") or os.environ.get("OPENALEX_API_KEY"))
        print(f"Config path: {CONFIG_PATH}")
        print(f"PubMed API key configured: {'yes' if has_pubmed else 'no'}")
        print(f"OpenAlex API key configured: {'yes' if has_openalex else 'no'}")
        print(f"easyscholar API key configured: {'yes' if has_easyscholar else 'no'}")
        print(f"Contact email configured: {'yes' if get_contact_email() else 'no'}")


def command_plan(args: argparse.Namespace) -> None:
    plan = build_query_plan(args.query)
    write_json(args.output, plan)
    print(f"Success! Query plan written to: {args.output}")


def openalex_uses_exact_search(query: str) -> bool:
    """OpenAlex rejects * and ? on the stemmed `search` parameter (HTTP 400)."""
    return bool(re.search(r"[*?]", query or ""))


def openalex_query_from_pubmed(query: str) -> str:
    """Drop PubMed field tags so the remaining Boolean text is the OpenAlex search."""
    text = query or ""
    text = re.sub(r'"?(?:19|20)\d{2}:(?:19|20)\d{2}"?\s*\[[^\]]*\]', " ", text)
    text = re.sub(r"\[[^\[\]]*\]", " ", text)
    text = re.sub(r"\(\s*\)", " ", text)
    text = re.sub(r"\s+\)", ")", text)
    text = re.sub(r"\(\s+", "(", text)
    text = compact_space(text)
    text = re.sub(r"^(?:AND|OR|NOT)\b\s*", "", text, flags=re.I)
    text = re.sub(r"\s+\b(?:AND|OR|NOT)$", "", text, flags=re.I)
    text = re.sub(r"\bAND\b(?:\s+\bAND\b)+", "AND", text, flags=re.I)
    return compact_space(text)


def normalize_openalex_query(query: str) -> str:
    query = compact_space(query)
    if re.search(r"\[[^\[\]]*\]", query):
        return openalex_query_from_pubmed(query)
    return query


def publication_year_filter(pubmed_query: str) -> str | None:
    """OpenAlex publication_year filter when the PubMed query already limits dates."""
    match = re.search(
        r'"((?:19|20)\d{2}):((?:19|20)\d{2})"\s*\[dp\]',
        pubmed_query or "",
        flags=re.I,
    )
    if not match:
        return None
    return f"{match.group(1)}-{match.group(2)}"


def get_contact_email(args: argparse.Namespace | None = None) -> str | None:
    """Contact address for polite-pool requests. Never written into search artifacts."""
    if args is not None:
        explicit = compact_space(str(getattr(args, "mailto", None) or ""))
        if explicit:
            return explicit
    env_mailto = compact_space(os.environ.get("OPENALEX_MAILTO") or "")
    if env_mailto:
        return env_mailto
    configured = compact_space(str(load_config().get("email") or ""))
    if configured:
        return configured
    fallback = compact_space(os.environ.get("CROSSREF_MAILTO") or "")
    return fallback or None


def get_openalex_api_key(args: argparse.Namespace | None = None) -> str | None:
    """Free OpenAlex API key. Never written into search artifacts."""
    if args is not None:
        explicit = compact_space(str(getattr(args, "openalex_api_key", None) or ""))
        if explicit:
            return explicit
    env_key = compact_space(os.environ.get("OPENALEX_API_KEY") or "")
    if env_key:
        return env_key
    configured = compact_space(str(load_config().get("openalex_api_key") or ""))
    return configured or None


def build_query_plan(query: str) -> dict[str, Any]:
    terms = extract_candidate_terms(query)
    year_range = detect_year_range(query)
    pubmed_query = " AND ".join(f"({term})" for term in terms) if terms else query
    year_filter = publication_year_filter(pubmed_query)
    return {
        "created_at": current_date(),
        "question": query,
        "constraints": {"year_range": year_range, "notes": []},
        "core_terms": terms,
        "expanded_terms": [],
        "exclude_terms": [],
        "mesh_terms": [],
        "pubmed_query": pubmed_query,
        "openalex_query": openalex_query_from_pubmed(pubmed_query) or compact_space(query),
        "openalex_filters": {"publication_year": year_filter} if year_filter else {},
        "arxiv_query": " ".join(terms) if terms else query,
        "wos_query": f"TS=(({' AND '.join(terms)}))" if terms else query,
        "screening_notes": [
            "Review and edit this machine-generated plan before relying on it.",
            "Add MeSH terms, synonyms, organism constraints, and exclusions explicitly.",
            "Use expand-query for LLM-assisted domain expansion of terms and MeSH vocabulary.",
        ],
        "expansion_source": None,
    }


def decomposition_text(value: Any, field: str) -> str:
    if not isinstance(value, str) or not (text := compact_space(value)):
        raise ValueError(f"{field} must be a non-empty string")
    return text


def load_problem_decomposition(path: str | Path) -> dict[str, Any]:
    data = load_json(path)
    concepts = data.get("concepts") if isinstance(data, dict) else None
    if not isinstance(concepts, list) or not concepts:
        raise ValueError("problem decomposition must contain a non-empty concepts array")

    validated = []
    ids: set[str] = set()
    for index, concept in enumerate(concepts):
        field = f"concepts[{index}]"
        if not isinstance(concept, dict):
            raise ValueError(f"{field} must be an object")
        concept_id = decomposition_text(concept.get("id"), f"{field}.id")
        if not re.fullmatch(r"[a-z][a-z0-9_-]*", concept_id):
            raise ValueError(f"{field}.id must start with a lowercase letter and use lowercase letters, digits, '_' or '-'")
        if concept_id in ids:
            raise ValueError(f"duplicate concept id: {concept_id}")
        ids.add(concept_id)
        role = decomposition_text(concept.get("role"), f"{field}.role")
        label = decomposition_text(concept.get("label"), f"{field}.label")
        terms = concept.get("terms")
        if not isinstance(terms, list) or not terms:
            raise ValueError(f"{field}.terms must be a non-empty array")
        validated_terms = []
        for term_index, term in enumerate(terms):
            term_field = f"{field}.terms[{term_index}]"
            if not isinstance(term, dict):
                raise ValueError(f"{term_field} must be an object")
            kind = term.get("kind")
            if kind not in ("free_text", "mesh"):
                raise ValueError(f"{term_field}.kind must be 'free_text' or 'mesh'")
            text = decomposition_text(term.get("text"), f"{term_field}.text")
            validated_terms.append({"kind": kind, "text": text})
        validated.append({"id": concept_id, "role": role, "label": label, "terms": validated_terms})
    return {"concepts": validated}


def trace_query_concepts(source: str, query: str, decomposition: dict[str, Any]) -> list[dict[str, Any]]:
    # Ignore field tags and Boolean operators outside quotes. The separator
    # prevents a multiword term from matching across a removed operator or tag.
    query_text = re.sub(
        r'"[^"]*"|\[[^\[\]]*\]|(?<![^\s()])(?:AND|OR|NOT)(?![^\s()])',
        lambda match: match[0] if match[0].startswith('"') else "\n",
        query,
    ).casefold()
    coverage = []
    for concept in decomposition["concepts"]:
        matched_terms = [
            term for term in concept["terms"]
            if re.search(rf"(?<!\w){re.escape(term['text'].casefold())}(?!\w)", query_text)
        ]
        if matched_terms:
            coverage.append({"concept_id": concept["id"], "matched_terms": matched_terms})
    if not coverage:
        raise ValueError(f"{SOURCE_DISPLAY[source]} query does not match any problem decomposition term")
    return coverage


def pubmed_interval(api_key: str | None) -> float:
    return 0.11 if api_key else 0.34


def get_pubmed_api_key(args: argparse.Namespace) -> str | None:
    if args.api_key:
        return args.api_key
    if os.environ.get("PUBMED_API_KEY"):
        return os.environ["PUBMED_API_KEY"]
    return load_config().get("pubmed_api_key") or None


def get_easyscholar_api_key(args: argparse.Namespace) -> str | None:
    """Resolve easyscholar secretKey from args, env, or config."""
    if getattr(args, "easyscholar_api_key", None):
        return args.easyscholar_api_key
    if os.environ.get("EASYSCHOLAR_SECRET_KEY"):
        return os.environ["EASYSCHOLAR_SECRET_KEY"]
    return load_config().get("easyscholar_secret_key") or None


def resolve_pubmed_query(args: argparse.Namespace) -> str:
    query = compact_space(getattr(args, "query", "") or "")
    if query:
        return query
    query_json = getattr(args, "query_json", None)
    if query_json:
        data = load_json(query_json)
        field = getattr(args, "query_field", "pubmed_query") or "pubmed_query"
        value = compact_space(data.get(field, ""))
        if value:
            return value
        raise ValueError(f"query field '{field}' was empty in {query_json}")
    raise ValueError("provide --query or --query-json")


def pubmed_url(endpoint: str, params: dict[str, Any]) -> str:
    return f"{NCBI_BASE}/{endpoint}?{urllib.parse.urlencode(params)}"


def parse_identifier_list(values: list[str] | str | None) -> list[str]:
    if not values:
        return []
    if isinstance(values, str):
        values = [values]
    items: list[str] = []
    for value in values:
        for part in re.split(r"[\s,;]+", str(value or "").strip()):
            if part and part not in items:
                items.append(part)
    return items


def pubmed_esearch_ids(term: str, limit: int, api_key: str | None, sort: str = "relevance") -> tuple[list[str], int | None]:
    params: dict[str, Any] = {
        "db": "pubmed",
        "term": term,
        "retmode": "json",
        "retmax": limit,
        "sort": sort,
    }
    if api_key:
        params["api_key"] = api_key
    try:
        search_data = json.loads(request_text(pubmed_url("esearch.fcgi", params), "pubmed", pubmed_interval(api_key)))
    except json.JSONDecodeError as exc:
        raise RuntimeError(f"PubMed returned invalid JSON: {exc}") from exc
    esearch = search_data.get("esearchresult", {})
    ids = [str(item) for item in esearch.get("idlist", []) if item]
    hit_count: int | None
    try:
        hit_count = int(esearch["count"]) if esearch.get("count") is not None else None
    except (TypeError, ValueError):
        hit_count = None
    return ids, hit_count


def pubmed_efetch_records(ids: list[str], api_key: str | None) -> list[dict[str, Any]]:
    records: list[dict[str, Any]] = []
    interval = pubmed_interval(api_key)
    for start in range(0, len(ids), 100):
        batch = ids[start : start + 100]
        if not batch:
            continue
        fetch_params: dict[str, Any] = {
            "db": "pubmed",
            "id": ",".join(batch),
            "retmode": "xml",
            "rettype": "abstract",
        }
        if api_key:
            fetch_params["api_key"] = api_key
        xml_text = request_text(pubmed_url("efetch.fcgi", fetch_params), "pubmed", interval)
        records.extend(parse_pubmed_xml(xml_text))
    return records


def write_pubmed_records(path: str | Path, query: str, records: list[dict[str, Any]], limit: int, hit_count: int | None) -> None:
    write_json(
        path,
        {
            "source": "pubmed",
            "query": query,
            "retrieved_at": current_date(),
            "limit": limit,
            "count": len(records),
            "hit_count": hit_count,
            "records": records,
        },
    )
    print(f"Success! PubMed records written to: {path}")


def command_search_pubmed(args: argparse.Namespace) -> None:
    query = resolve_pubmed_query(args)
    api_key = get_pubmed_api_key(args)
    ids, hit_count = pubmed_esearch_ids(query, int(args.limit), api_key)
    records = pubmed_efetch_records(ids, api_key)
    write_pubmed_records(args.output, query, records, int(args.limit), hit_count)


def command_lookup_title(args: argparse.Namespace) -> None:
    title = compact_space(getattr(args, "title", "") or getattr(args, "query", "") or "")
    if not title:
        raise ValueError("lookup-title requires --title")
    query = f'"{title}"[Title]'
    api_key = get_pubmed_api_key(args)
    limit = int(getattr(args, "limit", 5) or 5)
    ids, hit_count = pubmed_esearch_ids(query, limit, api_key)
    records = pubmed_efetch_records(ids, api_key)
    write_pubmed_records(args.output, query, records, limit, hit_count)


def command_fetch_ids(args: argparse.Namespace) -> None:
    pmids = []
    for raw in parse_identifier_list(getattr(args, "pmid", None)):
        match = re.search(r"\d+", raw)
        if match and match.group(0) not in pmids:
            pmids.append(match.group(0))
    dois = []
    for raw in parse_identifier_list(getattr(args, "doi", None)):
        doi = canonical_doi(raw)
        if doi and doi not in dois:
            dois.append(doi)
    if not pmids and not dois:
        raise ValueError("fetch-ids requires --pmid and/or --doi")
    api_key = get_pubmed_api_key(args)
    unresolved: list[str] = []
    if dois:
        term = " OR ".join(f'"{doi}"[doi]' for doi in dois)
        found, _ = pubmed_esearch_ids(term, max(len(dois) * 3, 10), api_key)
        for pmid in found:
            if pmid not in pmids:
                pmids.append(pmid)
        # Mark DOIs that did not resolve after fetch, once records are in hand.
    records = pubmed_efetch_records(pmids, api_key)
    found_dois = {record_doi(record) for record in records}
    for doi in dois:
        if doi.lower() not in found_dois:
            unresolved.append(doi)
    requested = list(pmids)
    fetched_pmids = {record_pmid(record) for record in records}
    for pmid in requested:
        if pmid not in fetched_pmids:
            unresolved.append(f"pmid:{pmid}")
    payload = {
        "source": "pubmed",
        "query": "fetch-ids",
        "retrieved_at": current_date(),
        "limit": len(records),
        "count": len(records),
        "hit_count": len(records),
        "requested_pmids": [p for p in parse_identifier_list(getattr(args, "pmid", None))],
        "requested_dois": dois,
        "unresolved": unresolved,
        "records": records,
    }
    write_json(args.output, payload)
    print(f"Success! PubMed records written to: {args.output}")
    if unresolved:
        print(f"WARNING: unresolved identifiers: {', '.join(unresolved)}", file=sys.stderr)


def command_show_records(args: argparse.Namespace) -> None:
    data = load_json(args.input)
    records = data.get("records")
    if not isinstance(records, list):
        raise ValueError(f"{args.input} has no records array")
    fields = [item.strip() for item in str(args.fields).split(",") if item.strip()]
    if not fields:
        raise ValueError("--fields must list at least one column")
    top_n = int(args.top)
    rows = records[:top_n]
    table: list[list[str]] = [fields]
    for record in rows:
        row: list[str] = []
        for field in fields:
            if field in {"id", "evidence_id", "stable_id"}:
                value = easyscholar_stable_evidence_id(record)
            else:
                raw = record.get(field)
                if isinstance(raw, list):
                    value = "; ".join(str(item) for item in raw)
                else:
                    value = "" if raw is None else str(raw)
            row.append(compact_space(value).replace("\t", " "))
        table.append(row)
    widths = [max(len(row[i]) for row in table) for i in range(len(fields))]
    lines = []
    for index, row in enumerate(table):
        line = "  ".join(cell.ljust(widths[i]) for i, cell in enumerate(row))
        lines.append(line.rstrip())
        if index == 0:
            lines.append("  ".join("-" * widths[i] for i in range(len(fields))))
    text = "\n".join(lines)
    output = getattr(args, "output", None)
    if output:
        Path(output).write_text(text + "\n", encoding="utf-8")
    print(text)


def parse_pubmed_xml(xml_text: str) -> list[dict[str, Any]]:
    root = ET.fromstring(xml_text)
    records: list[dict[str, Any]] = []
    for article in root.findall(".//PubmedArticle"):
        medline = article.find("MedlineCitation")
        pmid = text_of(medline.find("PMID") if medline is not None else None)
        art = article.find(".//Article")
        title = text_of(art.find("ArticleTitle") if art is not None else None)
        abstract_parts = [text_of(node) for node in article.findall(".//Abstract/AbstractText")]
        abstract = compact_space(" ".join(part for part in abstract_parts if part))
        journal = text_of(article.find(".//Journal/Title"))
        year = extract_pubmed_year(article)
        doi = ""
        for node in article.findall(".//ArticleId"):
            if node.attrib.get("IdType", "").lower() == "doi":
                doi = text_of(node)
                break
        mesh_terms = [text_of(node.find("DescriptorName")) for node in article.findall(".//MeshHeading")]
        article_types = [text_of(node) for node in article.findall(".//PublicationType")]
        authors = extract_pubmed_authors(article)
        issns = []
        for node in article.findall(".//Journal/ISSN"):
            issn = normalize_issn(text_of(node))
            if issn and issn not in issns:
                issns.append(issn)
        issn_l = normalize_issn(text_of(article.find(".//MedlineJournalInfo/ISSNLinking")))
        if issn_l and issn_l not in issns:
            issns.append(issn_l)
        abbreviations = [
            text_of(article.find(path))
            for path in (".//Journal/ISOAbbreviation", ".//MedlineJournalInfo/MedlineTA")
        ]
        volume = text_of(article.find(".//JournalIssue/Volume"))
        issue = text_of(article.find(".//JournalIssue/Issue"))
        pages = text_of(article.find(".//Pagination/MedlinePgn"))
        records.append(
            {
                "source": "pubmed",
                "id": pmid,
                "pmid": pmid,
                "title": title,
                "abstract": abstract,
                "authors": authors,
                "journal": journal,
                "year": year,
                "published": str(year) if year else "",
                "doi": doi,
                "url": f"https://pubmed.ncbi.nlm.nih.gov/{pmid}/" if pmid else "",
                "issns": issns,
                "issn_l": issn_l,
                "journal_abbreviations": list(dict.fromkeys(name for name in abbreviations if name)),
                "mesh_terms": [term for term in mesh_terms if term],
                "article_types": [kind for kind in article_types if kind],
                "volume": volume,
                "issue": issue,
                "pages": pages,
            }
        )
    return records


def extract_pubmed_year(article: ET.Element) -> int | None:
    for path in [
        ".//ArticleDate/Year",
        ".//JournalIssue/PubDate/Year",
        ".//DateCompleted/Year",
        ".//DateRevised/Year",
    ]:
        value = text_of(article.find(path))
        if value.isdigit():
            return int(value)
    medline_date = text_of(article.find(".//JournalIssue/PubDate/MedlineDate"))
    match = re.search(r"(19|20)\d{2}", medline_date)
    return int(match.group(0)) if match else None


def extract_pubmed_authors(article: ET.Element) -> list[str]:
    authors: list[str] = []
    for node in article.findall(".//AuthorList/Author"):
        collective = text_of(node.find("CollectiveName"))
        if collective:
            authors.append(collective)
            continue
        last = text_of(node.find("LastName"))
        initials = text_of(node.find("Initials"))
        if last:
            authors.append(f"{last} {initials}".strip())
    return authors


def command_search_arxiv(args: argparse.Namespace) -> None:
    params = {
        "search_query": f"all:{args.query}",
        "start": 0,
        "max_results": args.limit,
        "sortBy": "relevance",
        "sortOrder": "descending",
    }
    xml_text = request_text(f"{ARXIV_BASE}?{urllib.parse.urlencode(params)}", "arxiv", 3.0)
    records = parse_arxiv_xml(xml_text)
    output = {
        "source": "arxiv",
        "query": args.query,
        "retrieved_at": current_date(),
        "limit": args.limit,
        "count": len(records),
        "records": records,
    }
    write_json(args.output, output)
    print(f"Success! arXiv records written to: {args.output}")


def parse_arxiv_xml(xml_text: str) -> list[dict[str, Any]]:
    ns = {"atom": "http://www.w3.org/2005/Atom", "arxiv": "http://arxiv.org/schemas/atom"}
    root = ET.fromstring(xml_text)
    records: list[dict[str, Any]] = []
    for entry in root.findall("atom:entry", ns):
        url = text_of(entry.find("atom:id", ns))
        arxiv_id = url.rstrip("/").split("/")[-1] if url else ""
        published = text_of(entry.find("atom:published", ns))
        year = int(published[:4]) if re.match(r"\d{4}", published) else None
        doi = text_of(entry.find("arxiv:doi", ns))
        authors = [text_of(author.find("atom:name", ns)) for author in entry.findall("atom:author", ns)]
        categories = [node.attrib.get("term", "") for node in entry.findall("atom:category", ns)]
        records.append(
            {
                "source": "arxiv",
                "id": arxiv_id,
                "title": text_of(entry.find("atom:title", ns)),
                "abstract": text_of(entry.find("atom:summary", ns)),
                "authors": [author for author in authors if author],
                "journal": "arXiv",
                "year": year,
                "published": published,
                "doi": doi,
                "url": url,
                "issns": [],
                "mesh_terms": [],
                "article_types": ["preprint"],
                "categories": [cat for cat in categories if cat],
            }
        )
    return records


def canonical_doi(value: Any) -> str:
    text = compact_space(str(value or ""))
    text = re.sub(r"^https?://(?:dx\.)?doi\.org/", "", text, flags=re.I)
    text = re.sub(r"^doi:\s*", "", text, flags=re.I)
    return text.strip(" .")


def record_doi(record: dict[str, Any]) -> str:
    return canonical_doi(record.get("doi") or record.get("DOI") or "").lower()


def record_pmid(record: dict[str, Any]) -> str:
    raw = record.get("pmid") or record.get("PMID") or record.get("pubmed_id") or ""
    if not raw and str(record.get("source") or "") == "pubmed":
        raw = record.get("id") or ""
    match = re.search(r"\d+", str(raw))
    return match.group(0) if match else ""


def title_dedup_key(title: str) -> str:
    return re.sub(r"[^a-z0-9]+", "", (title or "").lower())


def reconstruct_abstract(inverted: Any) -> str:
    if not isinstance(inverted, dict):
        return ""
    positions: list[tuple[int, str]] = []
    for word, locs in inverted.items():
        if isinstance(locs, int):
            locs = [locs]
        if not isinstance(locs, list):
            continue
        for loc in locs:
            if isinstance(loc, int):
                positions.append((loc, str(word)))
    positions.sort(key=lambda item: item[0])
    return compact_space(" ".join(word for _, word in positions))


def parse_openalex_work(work: dict[str, Any]) -> dict[str, Any]:
    raw_ids = work.get("ids")
    ids = raw_ids if isinstance(raw_ids, dict) else {}
    doi = canonical_doi(work.get("doi") or ids.get("doi") or "")
    pmid = record_pmid({"pmid": ids.get("pmid") or ""})
    openalex_url = str(work.get("id") or ids.get("openalex") or "")
    openalex_id = openalex_url.rstrip("/").split("/")[-1] if openalex_url else ""
    raw_location = work.get("primary_location")
    location = raw_location if isinstance(raw_location, dict) else {}
    raw_source = location.get("source")
    source = raw_source if isinstance(raw_source, dict) else {}
    issns: list[str] = []
    issn_l = normalize_issn(str(source.get("issn_l") or ""))
    raw_issns = source.get("issn") or []
    if isinstance(raw_issns, str):
        raw_issns = [raw_issns]
    for value in [*raw_issns, issn_l]:
        issn = normalize_issn(str(value or ""))
        if issn and issn not in issns:
            issns.append(issn)
    authors: list[str] = []
    for authorship in work.get("authorships") or []:
        if not isinstance(authorship, dict):
            continue
        raw_author = authorship.get("author")
        author = raw_author if isinstance(raw_author, dict) else {}
        name = compact_space(str(author.get("display_name") or ""))
        if name:
            authors.append(name)
    year = work.get("publication_year") if isinstance(work.get("publication_year"), int) else None
    work_type = compact_space(str(work.get("type") or ""))
    landing = compact_space(str(location.get("landing_page_url") or ""))
    if doi:
        url = f"https://doi.org/{doi}"
    elif pmid:
        url = f"https://pubmed.ncbi.nlm.nih.gov/{pmid}/"
    else:
        url = landing or openalex_url
    record: dict[str, Any] = {
        "source": "openalex",
        "id": openalex_id,
        "title": compact_space(str(work.get("display_name") or work.get("title") or "")),
        "abstract": reconstruct_abstract(work.get("abstract_inverted_index")),
        "authors": authors,
        "journal": compact_space(str(source.get("display_name") or "")),
        "year": year,
        "published": str(work.get("publication_date") or (year or "")),
        "doi": doi,
        "url": url,
        "issns": issns,
        "issn_l": issn_l,
        "mesh_terms": [],
        "article_types": [work_type] if work_type else [],
        "openalex_id": openalex_id,
    }
    if pmid:
        record["pmid"] = pmid
    return record


def openalex_interval(api_key: str | None) -> float:
    return 0.15 if api_key else 1.1


def command_search_openalex(args: argparse.Namespace) -> None:
    query = compact_space(getattr(args, "query", "") or "")
    if not query:
        raise ValueError("OpenAlex search requires a non-empty query")
    api_key = get_openalex_api_key(args)
    if not api_key:
        print(
            "WARNING: OpenAlex is running without OPENALEX_API_KEY; requests use the slow anonymous pool. "
            "Get a free key at https://openalex.org and set OPENALEX_API_KEY.",
            file=sys.stderr,
        )
    year = compact_space(str(getattr(args, "publication_year", "") or ""))
    query = normalize_openalex_query(query)
    if not query:
        raise ValueError("OpenAlex search requires a non-empty query after dropping PubMed field tags")
    search_field = "search.exact" if openalex_uses_exact_search(query) else "search"
    per_page = min(int(args.limit), OPENALEX_PAGE_SIZE)
    records: list[dict[str, Any]] = []
    cursor = "*"
    hit_count: int | None = None
    while len(records) < args.limit:
        params: dict[str, Any] = {
            search_field: query,
            "per-page": min(per_page, args.limit - len(records)),
            "sort": "relevance_score:desc",
            "cursor": cursor,
        }
        if year:
            params["filter"] = f"publication_year:{year}"
        if api_key:
            params["api_key"] = api_key
        url = f"{OPENALEX_BASE}?{urllib.parse.urlencode(params)}"
        try:
            payload = json.loads(request_text(url, "openalex", openalex_interval(api_key)))
        except json.JSONDecodeError as exc:
            raise RuntimeError(f"OpenAlex returned invalid JSON: {exc}") from exc
        if not isinstance(payload, dict):
            break
        raw_meta = payload.get("meta")
        meta = raw_meta if isinstance(raw_meta, dict) else {}
        if hit_count is None and meta.get("count") is not None:
            try:
                hit_count = int(meta["count"])
            except (TypeError, ValueError):
                hit_count = None
        batch = payload.get("results") or []
        if not isinstance(batch, list) or not batch:
            break
        for work in batch:
            if isinstance(work, dict):
                records.append(parse_openalex_work(work))
            if len(records) >= args.limit:
                break
        cursor = str(meta.get("next_cursor") or "")
        if not cursor:
            break
    output = {
        "source": "openalex",
        "query": query,
        "filters": {"publication_year": year} if year else {},
        "retrieved_at": current_date(),
        "limit": args.limit,
        "count": len(records),
        "hit_count": hit_count,
        "api_key_configured": bool(api_key),
        "search_field": search_field,
        "records": records,
    }
    write_json(args.output, output)
    print(f"Success! OpenAlex records written to: {args.output}")


def normalize_issn(value: str) -> str:
    cleaned = re.sub(r"[^0-9Xx]", "", value or "").upper()
    if len(cleaned) == 8:
        return f"{cleaned[:4]}-{cleaned[4:]}"
    return cleaned


def normalize_journal_name(value: str) -> str:
    """Normalize a journal name for cache-key and fuzzy matching.

    Steps: compact whitespace, lowercase, remove punctuation/non-alphanumerics,
    strip leading articles (the, journal of, annals of), collapse spaces.
    """
    text = compact_space(value or "")
    text = text.lower()
    # Replace punctuation and non-alphanumeric with space, but keep CJK chars.
    text = re.sub(r"[^\w一-鿿]", " ", text)
    text = compact_space(text)
    # Strip leading articles that are common in journal titles.
    prefixes = ("the journal of ", "journal of ", "journal of the ", "annals of ", "the ")
    changed = True
    while changed:
        changed = False
        for prefix in prefixes:
            if text.startswith(prefix):
                text = text[len(prefix):]
                changed = True
                break
    return compact_space(text)


def strip_journal_abbreviation(value: str) -> str:
    """Drop a trailing " : ABBREVIATION" suffix (PubMed export style) from a journal title.

    PubMed writes titles like "Cellular and molecular life sciences : CMLS".
    The tail after the last colon (ASCII or fullwidth) is treated as an
    abbreviation only when it is short, ASCII, and has no lowercase letters,
    so ordinary subtitles after a colon survive untouched.
    """
    text = compact_space(value or "")
    if not text:
        return text
    match = re.search(r"\s*[:\uff1a]\s*([^:\uff1a]+)$", text)
    if match:
        tail = compact_space(match.group(1))
        if tail and len(tail) <= 30 and re.fullmatch(r"[A-Z0-9 &\-./]+", tail):
            head = compact_space(text[: match.start()])
            if head:
                return head
    return text


def record_issns(record: dict[str, Any]) -> list[str]:
    """Normalized ISSNs of an evidence record, deduplicated in order."""
    issns: list[str] = []
    for value in record.get("issns") or []:
        issn = normalize_issn(str(value or ""))
        if issn and issn not in issns:
            issns.append(issn)
    return issns


def load_easyscholar_cache(path: str | Path | None) -> dict[str, Any]:
    if path is not None:
        target = Path(path)
    else:
        target = next(
            (candidate for candidate in [DEFAULT_EASYSCHOLAR_CACHE, *legacy_easyscholar_cache_paths()] if candidate.exists()),
            DEFAULT_EASYSCHOLAR_CACHE,
        )
    if not target.exists():
        return {"version": 1, "created_at": current_date(), "entries": {}}
    try:
        data = load_json(target)
        if isinstance(data, dict) and isinstance(data.get("entries"), dict):
            return data
    except Exception as exc:
        print(f"EasyScholar cache load failed ({target}): {exc}; starting fresh.", file=sys.stderr)
    return {"version": 1, "created_at": current_date(), "entries": {}}


def save_easyscholar_cache(path: str | Path | None, cache: dict[str, Any]) -> None:
    target = Path(path) if path else DEFAULT_EASYSCHOLAR_CACHE
    target.parent.mkdir(parents=True, exist_ok=True)
    cache.setdefault("version", 1)
    cache["updated_at"] = current_date()
    write_json(target, cache)




def split_multi_value(value: Any) -> list[str]:
    text = compact_space(str(value or ""))
    if not text:
        return []
    parts = re.split(r"\s*(?:;|\||\n)\s*", text)
    return [part.strip() for part in parts if part.strip()]


def read_delimited_rows(path: str | Path) -> list[dict[str, str]]:
    source = Path(path)
    if source.suffix.lower() in {".xlsx", ".xls"}:
        raise ValueError("convert binary Excel exports to CSV or tab-delimited text before import")
    for encoding in ("utf-8-sig", "utf-8", "gbk"):
        try:
            text = source.read_text(encoding=encoding, errors="strict")
            break
        except UnicodeDecodeError:
            continue
    else:
        text = source.read_text(encoding="utf-8", errors="replace")
    sample = text[:4096]
    if source.suffix.lower() in {".tsv", ".tab", ".txt"}:
        delimiter = "\t"
    else:
        try:
            delimiter = csv.Sniffer().sniff(sample, delimiters=",\t;").delimiter
        except csv.Error:
            delimiter = "\t" if "\t" in sample else ","
    reader = csv.DictReader(text.splitlines(), delimiter=delimiter)
    rows = [dict(row) for row in reader]
    if not rows:
        raise ValueError(f"no tabular records found in {source}")
    return rows


def normalized_row(row: dict[str, str]) -> dict[str, str]:
    return {normalize_header(key): value for key, value in row.items()}


def first_wos_value(row: dict[str, str], candidates: list[str]) -> str:
    normalized = normalized_row(row)
    for candidate in candidates:
        value = normalized.get(normalize_header(candidate), "")
        if value:
            return compact_space(value)
    return ""


def parse_year_value(value: str) -> int | None:
    match = re.search(r"(19|20)\d{2}", value or "")
    return int(match.group(0)) if match else None


def normalize_wos_export_record(row: dict[str, str]) -> dict[str, Any]:
    title = first_wos_value(row, ["Article Title", "Title", "TI"])
    journal = first_wos_value(row, ["Source Title", "Publication Name", "Journal", "SO"])
    year = parse_year_value(first_wos_value(row, ["Publication Year", "Year Published", "PY", "Year"]))
    doi = first_wos_value(row, ["DOI", "DI"])
    accession = first_wos_value(row, ["UT (Unique WOS ID)", "UT", "Accession Number"])
    abstract = first_wos_value(row, ["Abstract", "AB"])
    authors = split_multi_value(first_wos_value(row, ["Authors", "Author Full Names", "AU", "AF"]))
    issns = []
    for value in split_multi_value(first_wos_value(row, ["ISSN", "SN"])):
        issn = normalize_issn(value)
        if issn and issn not in issns:
            issns.append(issn)
    for value in split_multi_value(first_wos_value(row, ["eISSN", "EI"])):
        issn = normalize_issn(value)
        if issn and issn not in issns:
            issns.append(issn)
    article_types = split_multi_value(first_wos_value(row, ["Document Type", "DT"]))
    keywords = split_multi_value(first_wos_value(row, ["Author Keywords", "Keywords", "DE", "ID"]))
    return {
        "source": "wos",
        "id": accession,
        "title": title,
        "abstract": abstract,
        "authors": authors,
        "journal": journal,
        "year": year,
        "published": str(year) if year else "",
        "doi": doi,
        "url": f"https://doi.org/{doi}" if doi else "",
        "issns": issns,
        "mesh_terms": [],
        "article_types": article_types,
        "keywords": keywords,
    }


def wos_import_identity(record: dict[str, Any]) -> tuple[str, str]:
    """Return a conservative identity key for merging official WoS export batches."""
    accession = str(record.get("id") or "").strip().casefold()
    if accession:
        return ("ut", accession)
    doi = str(record.get("doi") or "").strip().casefold()
    if doi:
        return ("doi", doi)
    return ("", "")


def command_import_wos_export(args: argparse.Namespace) -> None:
    input_paths = [Path(path) for path in args.input]
    records: list[dict[str, Any]] = []
    seen: set[tuple[str, str]] = set()
    duplicate_count = 0
    for path in input_paths:
        for row in read_delimited_rows(path):
            record = normalize_wos_export_record(row)
            if not (record.get("title") or record.get("doi") or record.get("id")):
                continue
            identity = wos_import_identity(record)
            if identity != ("", "") and identity in seen:
                duplicate_count += 1
                continue
            if identity != ("", ""):
                seen.add(identity)
            records.append(record)
    records = records[: args.limit]
    output = {
        "source": "wos",
        "query": args.query or "",
        "retrieved_at": current_date(),
        "input_files": [str(path) for path in input_paths],
        "limit": args.limit,
        "count": len(records),
        "records": records,
        "notes": [
            "Imported from an official Web of Science CSV/TSV export supplied by the user.",
            "The agent does not browse Web of Science.",
            "Records are de-duplicated by WoS UT, then DOI, before applying the explicit limit.",
            "Keep the export file outside the repository.",
        ],
        "duplicate_records_skipped": duplicate_count,
    }
    write_json(args.output, output)
    print(f"Success! Web of Science export imported to: {args.output}")


def normalize_header(value: str) -> str:
    return re.sub(r"[\s_\-]+", "", value or "").lower()


def pick_column(fieldnames: list[str], candidates: list[str]) -> str | None:
    normalized = {normalize_header(name): name for name in fieldnames}
    for candidate in candidates:
        if normalize_header(candidate) in normalized:
            return normalized[normalize_header(candidate)]
    return None


def parse_float_safe(value: Any) -> float | None:
    if value is None:
        return None
    text = str(value).strip()
    if not text or text.upper() in {"N/A", "NA", "-"}:
        return None
    try:
        return float(text)
    except ValueError:
        return None


def normalize_zone(value: Any) -> str:
    return str(value or "").strip().upper().replace(" ", "")


def read_csv_rows(path: str | Path) -> tuple[list[str], list[dict[str, str]]]:
    for encoding in ("utf-8-sig", "utf-8", "gbk"):
        try:
            with Path(path).open("r", encoding=encoding, newline="", errors="strict") as handle:
                reader = csv.DictReader(handle)
                rows = [dict(row) for row in reader]
                return list(reader.fieldnames or []), rows
        except UnicodeDecodeError:
            continue
    with Path(path).open("r", encoding="utf-8", newline="", errors="replace") as handle:
        reader = csv.DictReader(handle)
        rows = [dict(row) for row in reader]
        return list(reader.fieldnames or []), rows


def journal_metric_columns(fieldnames: list[str]) -> dict[str, str | None]:
    return {
        "journal": pick_column(fieldnames, ["Journal", "期刊名称", "名字", "全称", "简称", "journal_name"]),
        "abbreviation": pick_column(fieldnames, ["Abbreviation", "Journal Abbreviation", "ISO Abbreviation"]),
        "issn": pick_column(fieldnames, ["ISSN", "Print ISSN", "P-ISSN"]),
        "eissn": pick_column(fieldnames, ["EISSN", "E-ISSN", "Electronic ISSN"]),
        "issn_l": pick_column(fieldnames, ["ISSN-L", "ISSNLinking"]),
        "cas_zone": pick_column(fieldnames, ["CAS-zone", "CAS分区", "大类分区", "中科院分区"]),
        "jcr_zone": pick_column(fieldnames, ["JCR-zone", "JCR分区", "JCR", "Q分区"]),
        "impact_factor": pick_column(fieldnames, ["2024-IF", "2024最新IF", "2023最新IF", "最新影响因子", "影响因子", "Impact Factor", "IF"]),
        "five_year_if": pick_column(fieldnames, ["5-year-IF", "5年IF", "5 Year IF"]),
        "rank": pick_column(fieldnames, ["JIF Rank", "排名", "Rank"]),
    }


def load_journal_metrics(path: str | Path) -> list[dict[str, Any]]:
    fieldnames, rows = read_csv_rows(path)
    cols = journal_metric_columns(fieldnames)
    if not any(cols[key] for key in ("issn", "eissn", "issn_l")):
        raise ValueError("journal metrics CSV must contain an ISSN, EISSN, or ISSN-L column")
    metrics: list[dict[str, Any]] = []
    for row in rows:
        issns = []
        for key in ("issn", "eissn", "issn_l"):
            col = cols[key]
            if col:
                issn = normalize_issn(row.get(col, ""))
                if issn and issn not in issns:
                    issns.append(issn)
        journal = row.get(cols["journal"], "").strip() if cols["journal"] else ""
        abbreviation = row.get(cols["abbreviation"], "").strip() if cols["abbreviation"] else ""
        if not (issns or journal or abbreviation):
            continue
        metrics.append(
            {
                "journal": journal,
                "abbreviation": abbreviation,
                "issns": issns,
                "cas_zone": row.get(cols["cas_zone"], "").strip() if cols["cas_zone"] else "",
                "jcr_zone": row.get(cols["jcr_zone"], "").strip() if cols["jcr_zone"] else "",
                "impact_factor": row.get(cols["impact_factor"], "").strip() if cols["impact_factor"] else "",
                "five_year_if": row.get(cols["five_year_if"], "").strip() if cols["five_year_if"] else "",
                "rank": row.get(cols["rank"], "").strip() if cols["rank"] else "",
            }
        )
    return metrics


JOURNAL_METRIC_FIELDS = ("cas_zone", "jcr_zone", "impact_factor", "five_year_if", "rank")


class JournalMetricsIndex:
    """Resolve records against the full table before journal quality filters."""

    def __init__(self, metrics: list[dict[str, Any]]) -> None:
        self.by_issn = {issn: metric for metric in metrics for issn in metric["issns"]}
        self.by_name: dict[str, list[dict[str, Any]]] = {}
        for metric in metrics:
            for value in (metric["journal"], metric["abbreviation"]):
                if key := journal_name_key(value):
                    self.by_name.setdefault(key, []).append(metric)

    def match(self, record: dict[str, Any]) -> tuple[dict[str, Any], str] | None:
        issn_l = normalize_issn(record.get("issn_l") or "")
        for issn in record_issns(record):
            if issn != issn_l and issn in self.by_issn:
                return self.by_issn[issn], "issn"
        if issn_l in self.by_issn:
            return self.by_issn[issn_l], "issn_l"

        names = [record.get("journal"), *(record.get("journal_abbreviations") or [])]
        candidates = [metric for name in names for metric in self.by_name.get(journal_name_key(name), [])]
        values = {tuple(metric[field] for field in JOURNAL_METRIC_FIELDS) for metric in candidates}
        if len(values) == 1:
            return candidates[0], "name"
        return None


def metric_matches(
    metric: dict[str, Any],
    cas_zones: list[str] | None,
    jcr_zones: list[str] | None,
    if_min: float | None,
    if_max: float | None,
) -> bool:
    if cas_zones and normalize_zone(metric.get("cas_zone")) not in {normalize_zone(zone) for zone in cas_zones}:
        return False
    if jcr_zones and normalize_zone(metric.get("jcr_zone")) not in {normalize_zone(zone) for zone in jcr_zones}:
        return False
    if if_min is not None or if_max is not None:
        impact = parse_float_safe(metric.get("impact_factor"))
        if impact is None:
            return False
        if if_min is not None and impact < if_min:
            return False
        if if_max is not None and impact > if_max:
            return False
    return True


def command_journal_filter_query(args: argparse.Namespace) -> None:
    metrics = load_journal_metrics(args.journal_metrics)
    selected = [
        metric
        for metric in metrics
        if metric_matches(
            metric,
            getattr(args, "cas_zones", None),
            getattr(args, "jcr_zones", None),
            getattr(args, "if_min", None),
            getattr(args, "if_max", None),
        )
    ]
    issns: list[str] = []
    for metric in selected:
        for issn in metric["issns"]:
            if issn and issn not in issns:
                issns.append(issn)
    query = " OR ".join(f'("{issn}"[ISSN])' for issn in issns)
    if len(issns) > 1:
        query = f"({query})"

    # Optional MeSH terms clause
    mesh_clause = ""
    mesh_terms = args.mesh_terms or []
    if mesh_terms:
        mesh_parts = [f'"{term}"[MeSH Terms]' for term in mesh_terms]
        mesh_clause = " OR ".join(mesh_parts)
        if len(mesh_parts) > 1:
            mesh_clause = f"({mesh_clause})"

    # Combined query: ISSN filter AND MeSH filter
    combined_parts = []
    if query:
        combined_parts.append(query)
    if mesh_clause:
        combined_parts.append(mesh_clause)
    combined_query = " AND ".join(combined_parts) if combined_parts else ""

    output = {
        "created_at": current_date(),
        "source_file": str(args.journal_metrics),
        "filters": {
            "cas_zones": args.cas_zones or [],
            "jcr_zones": args.jcr_zones or [],
            "if_min": args.if_min,
            "if_max": args.if_max,
            "mesh_terms": mesh_terms,
        },
        "matched_journals": len(selected),
        "matched_issns": len(issns),
        "pubmed_issn_query": query,
        "pubmed_mesh_query": mesh_clause,
        "pubmed_combined_query": combined_query,
        "journals": selected,
    }
    write_json(args.output, output)
    if args.markdown:
        lines = [
            "# PubMed ISSN + MeSH Filter Query",
            "",
            f"- Matched journals: {len(selected)}",
            f"- Matched ISSNs: {len(issns)}",
            f"- MeSH terms: {', '.join(mesh_terms) if mesh_terms else 'none'}",
            "",
            "### ISSN Query",
            "",
            "```text",
            query or "No ISSN matched the filters.",
            "```",
            "",
        ]
        if mesh_clause:
            lines += [
                "### MeSH Terms Query",
                "",
                "```text",
                mesh_clause,
                "```",
                "",
                "### Combined Query (ISSN AND MeSH)",
                "",
                "```text",
                combined_query,
                "```",
                "",
            ]
        Path(args.markdown).write_text("\n".join(lines), encoding="utf-8")
    print(f"Success! PubMed ISSN filter written to: {args.output}")


def command_compose_pubmed_query(args: argparse.Namespace) -> None:
    data = load_json(args.filter_json)
    filter_query = compact_space(data.get(args.filter_field, ""))
    if not filter_query:
        fallback = "pubmed_combined_query" if args.filter_field != "pubmed_combined_query" else "pubmed_issn_query"
        filter_query = compact_space(data.get(fallback, ""))
    if not filter_query:
        raise ValueError(f"no PubMed filter query found in {args.filter_json}")
    pubmed_query = f"({args.core_query}) AND ({filter_query})"
    output = {
        "created_at": current_date(),
        "core_query": args.core_query,
        "filter_json": str(args.filter_json),
        "filter_field": args.filter_field,
        "filter_query": filter_query,
        "pubmed_query": pubmed_query,
    }
    write_json(args.output, output)
    if args.markdown:
        lines = [
            "# PubMed Combined Query",
            "",
            "```text",
            pubmed_query,
            "```",
            "",
        ]
        Path(args.markdown).write_text("\n".join(lines), encoding="utf-8")
    print(f"Success! Combined PubMed query written to: {args.output}")


def command_enrich_journal_metrics(args: argparse.Namespace) -> None:
    data = load_json(args.ranked_json)
    metrics = load_journal_metrics(args.journal_metrics)
    index = JournalMetricsIndex(metrics)

    def passes_filters(metric: dict[str, Any]) -> bool:
        return metric_matches(metric, args.cas_zones, args.jcr_zones, args.if_min, args.if_max)

    enriched = []
    for record in data.get("records", []):
        match = index.match(record)
        result = dict(record)
        if match and passes_filters(match[0]):
            metric, basis = match
            result["journal_metrics"] = {
                "journal": metric["journal"],
                **{field: metric[field] for field in JOURNAL_METRIC_FIELDS},
                "match_basis": basis,
            }
            result["score"] = round(float(result.get("score", 0)) + 1.0, 2)
            label = {"issn": "ISSN", "issn_l": "ISSN-L", "name": "name"}[basis]
            result.setdefault("score_reasons", []).append(f"journal metrics matched by {label}")
        elif getattr(args, "filter_to_matches", False):
            continue
        enriched.append(result)
    enriched.sort(key=lambda item: item.get("score", 0), reverse=True)
    for index, record in enumerate(enriched, start=1):
        record["rank"] = index
    data["records"] = enriched
    data["journal_metrics_file"] = str(args.journal_metrics)
    data["journal_metrics_filter"] = {
        "cas_zones": getattr(args, "cas_zones", None) or [],
        "jcr_zones": getattr(args, "jcr_zones", None) or [],
        "if_min": getattr(args, "if_min", None),
        "if_max": getattr(args, "if_max", None),
        "filter_to_matches": bool(getattr(args, "filter_to_matches", False)),
        "matched_metric_journals": sum(passes_filters(metric) for metric in metrics),
    }
    write_json(args.output, data)
    if args.csv:
        write_csv(args.csv, enriched)
    print(f"Success! Enriched ranked records written to: {args.output}")


# ---------------------------------------------------------------------------
# easyscholar.cc journal rank enrichment
# ---------------------------------------------------------------------------

EASYSCHOLAR_RANK_TEXT_FIELDS = [
    "oneRankText",
    "twoRankText",
    "threeRankText",
    "fourRankText",
    "fiveRankText",
]


def parse_easyscholar_custom_rank(custom_rank: dict[str, Any] | None) -> list[dict[str, Any]]:
    """Parse easyscholar customRank into a readable list of {dataset, rank}.

    The API returns rankInfo (list of dataset metadata) and rank (list of
    "uuid&&&rankIndex" strings). We resolve each rank string against rankInfo.
    """
    if not custom_rank or not isinstance(custom_rank, dict):
        return []

    rank_info_list = custom_rank.get("rankInfo") or []
    if isinstance(rank_info_list, dict):
        rank_info_list = [rank_info_list]
    rank_info_by_uuid = {
        str(info.get("uuid", "")): info
        for info in rank_info_list
        if isinstance(info, dict) and info.get("uuid")
    }

    raw_ranks = custom_rank.get("rank") or []
    if isinstance(raw_ranks, str):
        raw_ranks = [raw_ranks]

    results: list[dict[str, Any]] = []
    for raw in raw_ranks:
        if not isinstance(raw, str):
            continue
        parts = raw.split("&&&")
        if len(parts) != 2:
            continue
        uuid, rank_index_str = parts
        rank_index_str = rank_index_str.strip()
        if not rank_index_str.isdigit():
            continue
        rank_index = int(rank_index_str)
        info = rank_info_by_uuid.get(uuid)
        if not info:
            continue
        abb_name = info.get("abbName", "")
        text_field = EASYSCHOLAR_RANK_TEXT_FIELDS[rank_index - 1] if 1 <= rank_index <= 5 else None
        rank_text = info.get(text_field, "") if text_field else ""
        results.append(
            {
                "uuid": uuid,
                "dataset": abb_name,
                "rank_index": rank_index,
                "rank": rank_text,
            }
        )
    return results


def parse_easyscholar_official_rank(official_rank: dict[str, Any] | None) -> dict[str, Any]:
    """Extract non-empty fields from officialRank.all and officialRank.select."""
    if not official_rank or not isinstance(official_rank, dict):
        return {}

    def clean(value: Any) -> str | None:
        if value is None:
            return None
        text = str(value).strip()
        return text if text else None

    result: dict[str, Any] = {}
    for bucket in ("all", "select"):
        bucket_data = official_rank.get(bucket)
        if not isinstance(bucket_data, dict):
            continue
        cleaned = {key: value for key, value in bucket_data.items() if clean(value) is not None}
        if cleaned:
            result[bucket] = cleaned
    return result


def fetch_easyscholar_rank(
    publication_name: str,
    api_key: str | None,
    min_interval: float = 1.0,
) -> dict[str, Any] | None:
    """Fetch journal rank data from easyscholar.cc for a single publication name."""
    if not publication_name or not publication_name.strip():
        return None

    params: dict[str, str] = {"publicationName": publication_name.strip()}
    if api_key:
        params["secretKey"] = api_key

    url = f"{EASYSCHOLAR_BASE}?{urllib.parse.urlencode(params)}"
    safe_url = sanitize_url(url)

    try:
        text = request_text(url, "easyscholar", min_interval, retries=3)
        data = json.loads(text)
    except RateLimitError:
        raise
    except Exception as exc:
        print(f"EasyScholar request failed for '{publication_name}': {exc}", file=sys.stderr)
        return None

    if not isinstance(data, dict):
        print(f"EasyScholar returned non-JSON object for '{publication_name}'", file=sys.stderr)
        return None

    code = data.get("code")
    if code != 200:
        msg = data.get("msg", "unknown error")
        print(f"EasyScholar API error for '{publication_name}': {code} {msg}", file=sys.stderr)
        return None

    payload = data.get("data") or {}
    if not isinstance(payload, dict):
        print(f"EasyScholar returned empty data for '{publication_name}'", file=sys.stderr)
        return None

    return {
        "publication_name": publication_name.strip(),
        "official_rank": parse_easyscholar_official_rank(payload.get("officialRank")),
        "custom_rank": parse_easyscholar_custom_rank(payload.get("customRank")),
        "fetched_at": dt.datetime.now(dt.timezone.utc).isoformat(),
    }


def easyscholar_stable_evidence_id(record: dict[str, Any]) -> str:
    """Return the same stable evidence identity used by literature-manager."""
    doi = str(record.get("doi") or record.get("DOI") or "").strip().lower()
    doi = re.sub(r"^https?://(dx\.)?doi\.org/", "", doi)
    doi = re.sub(r"^doi:\s*", "", doi).rstrip(" .")
    if doi:
        computed = f"doi:{doi}"
    else:
        pmid_match = re.search(r"\d+", str(record.get("pmid") or record.get("PMID") or record.get("pubmed_id") or ""))
        if pmid_match:
            computed = f"pmid:{pmid_match.group(0)}"
        else:
            source = re.sub(r"[^a-z0-9]+", "-", str(record.get("source") or "source").lower()).strip("-") or "source"
            source_id = str(record.get("id") or record.get("source_id") or "").strip()
            if source_id:
                computed = f"source:{source}:{source_id}"
            else:
                title = re.sub(r"[\W_]+", " ", unicodedata.normalize("NFKC", str(record.get("title") or "")).lower(), flags=re.UNICODE)
                title = compact_space(title)
                if not title:
                    raise ValueError("evidence record has no stable identifier or usable title")
                computed = f"title-sha256:{hashlib.sha256(title.encode('utf-8')).hexdigest()}"
    supplied = str(record.get("evidence_id") or "").strip()
    if supplied and supplied != computed:
        raise ValueError(f"evidence ID mismatch: {supplied} != {computed}")
    return computed


def easyscholar_is_preprint(record: dict[str, Any]) -> bool:
    source = str(record.get("source") or "").casefold()
    item_type = str(record.get("itemType") or record.get("item_type") or "").casefold()
    raw_types = record.get("article_types") or record.get("publication_types") or []
    types = raw_types if isinstance(raw_types, list) else [raw_types]
    journal = str(record.get("journal") or record.get("publicationTitle") or "").casefold()
    return (
        source == "arxiv"
        or item_type == "preprint"
        or any("preprint" in str(value).casefold() for value in types)
        or any(server in journal for server in ("biorxiv", "medrxiv", "research square", "ssrn preprint"))
    )


def easyscholar_selected_indexes(records: list[dict[str, Any]], selection_path: str | None) -> list[int]:
    if not selection_path:
        return list(range(len(records)))
    selection = load_json(selection_path)
    if selection.get("schema_version") != "1.0" or not isinstance(selection.get("evidence_ids"), list) or not selection["evidence_ids"]:
        raise ValueError("selection JSON must contain schema_version 1.0 and non-empty evidence_ids")
    selected_ids = [str(value) for value in selection["evidence_ids"]]
    if len(set(selected_ids)) != len(selected_ids):
        raise ValueError("selection JSON contains duplicate evidence IDs")
    by_id = {easyscholar_stable_evidence_id(record): index for index, record in enumerate(records)}
    missing = [evidence_id for evidence_id in selected_ids if evidence_id not in by_id]
    if missing:
        raise ValueError(f"selection contains unknown evidence IDs: {', '.join(missing)}")
    return [by_id[evidence_id] for evidence_id in selected_ids]


def command_enrich_easyscholar(args: argparse.Namespace) -> None:
    """Enrich ranked records with easyscholar.cc journal rank data.

    Matches by journal name (the API requires publicationName). Uses a disk
    cache to avoid duplicate API calls across runs.
    """
    min_interval = getattr(args, "min_interval", 1.0) or 1.0
    cache_path = getattr(args, "cache", None)

    data = load_json(args.ranked_json)
    records = data.get("records", [])
    if not records:
        raise ValueError(f"no records found in {args.ranked_json}")
    selected_indexes = easyscholar_selected_indexes(records, getattr(args, "selection_json", None))
    selected_records = [records[index] for index in selected_indexes]
    preprint_indexes = {index for index in selected_indexes if easyscholar_is_preprint(records[index])}
    journal_indexes = [index for index in selected_indexes if index not in preprint_indexes]
    journal_records = [records[index] for index in journal_indexes]

    base_stats = {
        "selected": len(selected_records),
        "journal_records": len(journal_records),
        "preprints_skipped": len(preprint_indexes),
        "records_queried": len(journal_records),
        "missing_journal": sum(not compact_space(record.get("journal", "")) for record in journal_records),
    }
    api_key = get_easyscholar_api_key(args)
    if not api_key:
        data["easyscholar_enrichment"] = {
            "enabled": True,
            "status": "unavailable",
            "reason": "api-key-not-configured",
            "api_key_configured": False,
            "cache": str(cache_path) if cache_path else str(DEFAULT_EASYSCHOLAR_CACHE),
            "min_interval": min_interval,
            **base_stats,
            "unique_journals": 0,
            "cache_hits": 0,
            "api_calls": 0,
            "matched": 0,
            "unmatched": len(journal_records),
        }
        write_json(args.output, data)
        if args.csv:
            write_csv(args.csv, records)
        print(f"EasyScholar unavailable; unchanged evidence written to: {args.output}", file=sys.stderr)
        return

    cache = load_easyscholar_cache(cache_path)
    cache_entries = cache.setdefault("entries", {})

    journal_metrics_path = getattr(args, "journal_metrics", None) or str(DEFAULT_JOURNAL_METRICS)
    journal_index = None
    if journal_metrics_path and Path(journal_metrics_path).exists():
        try:
            metrics = load_journal_metrics(journal_metrics_path)
            if metrics:
                journal_index = JournalMetricsIndex(metrics)
        except Exception as exc:
            print(
                f"Journal metrics load failed ({journal_metrics_path}): {exc}; matching by name only.",
                file=sys.stderr,
            )
    if journal_index is None:
        journal_metrics_path = None

    def resolve_query_name(record: dict[str, Any]) -> tuple[str, str, str, list[str]]:
        """Pick the EasyScholar query name for one record.

        Returns (query_name, source, normalized cache key, legacy cache keys).
        Legacy keys are the pre-suffix-stripping cache keys so entries written
        by older runs still hit.
        """
        journal = compact_space(record.get("journal", ""))
        query_name = strip_journal_abbreviation(journal)
        source = "name"
        match = journal_index.match(record) if journal_index else None
        if match and match[0]["journal"]:
            metric, source = match
            query_name = metric["journal"]
        norm = normalize_journal_name(query_name)
        raw_norm = normalize_journal_name(journal)
        legacy = [raw_norm] if raw_norm and raw_norm != norm else []
        return query_name, source, norm, legacy

    # Collect unique query names, mapping normalized key -> query details.
    journal_map: dict[str, tuple[str, str, list[str]]] = {}
    issn_resolved = 0
    for record in journal_records:
        query_name, source, norm, legacy = resolve_query_name(record)
        if not norm or not query_name:
            continue
        if source in {"issn", "issn_l"}:
            issn_resolved += 1
        if norm not in journal_map:
            journal_map[norm] = (query_name, source, legacy)

    # Counts plus at most one string flag (`stopped_early`), so Any values.
    stats: dict[str, Any] = {
        **base_stats,
        "unique_journals": len(journal_map),
        "issn_name_resolved": issn_resolved,
        "cache_hits": 0,
        "api_calls": 0,
        "matched": 0,
        "unmatched": 0,
    }

    fetched: dict[str, dict[str, Any] | None] = {}
    deadline = None
    max_seconds = getattr(args, "max_seconds", None)
    if max_seconds is not None:
        deadline = time.monotonic() + float(max_seconds)
    stopped_early = False
    for norm, (query_name, _source, legacy_keys) in journal_map.items():
        # Dual-key cache read: the cleaned/official key first, then the older
        # keys that still contain the abbreviation suffix.
        cached_entry = None
        for key in (norm, *legacy_keys):
            if key in cache_entries:
                cached_entry = cache_entries[key]
                break
        if cached_entry is not None:
            fetched[norm] = cached_entry
            stats["cache_hits"] += 1
            continue
        if deadline is not None and time.monotonic() >= deadline:
            stopped_early = True
            stats["stopped_early"] = "max-seconds"
            break

        result = fetch_easyscholar_rank(query_name, api_key, min_interval=min_interval)
        stats["api_calls"] += 1
        fetched[norm] = result
        if result:
            cache_entries[norm] = result
            save_easyscholar_cache(cache_path, cache)

    # Attach results to records.
    unmatched: list[str] = []
    for record in journal_records:
        query_name, source, norm, _legacy = resolve_query_name(record)
        if not query_name:
            continue
        journal = compact_space(record.get("journal", "")) or query_name
        result = fetched.get(norm)
        if not result:
            unmatched.append(journal)
            continue

        official_rank = result.get("official_rank") or {}
        custom_rank = result.get("custom_rank") or []

        # Determine if the API actually returned usable data.
        has_usable_data = bool(official_rank.get("all") or official_rank.get("select") or custom_rank)
        if not has_usable_data:
            unmatched.append(journal)
            continue

        stats["matched"] += 1
        match_method = "exact" if query_name == result.get("publication_name", query_name) else "query"
        record["easyscholar"] = {
            "query_name": query_name,
            "query_source": source,
            "matched_name": result.get("publication_name", query_name),
            "match_method": match_method,
            "official_rank": official_rank,
            "custom_rank": custom_rank,
            "fetched_at": result.get("fetched_at"),
            "cache_key": norm,
        }
        record.setdefault("score_reasons", []).append("easyscholar journal rank enriched")

    stats["unmatched"] = len(set(unmatched))

    data["easyscholar_enrichment"] = {
        "enabled": True,
        "status": "complete" if not stats["unmatched"] and not stats.get("stopped_early") else "partial",
        "api_key_configured": True,
        "cache": str(cache_path) if cache_path else str(DEFAULT_EASYSCHOLAR_CACHE),
        "journal_metrics_source": str(journal_metrics_path) if journal_metrics_path else None,
        "min_interval": min_interval,
        **stats,
    }

    write_json(args.output, data)
    if args.csv:
        write_csv(args.csv, data.get("records", []))
    print(f"Success! easyscholar enrichment written to: {args.output}")


# ---------------------------------------------------------------------------
# Citation enrichment (Semantic Scholar / Crossref)
# ---------------------------------------------------------------------------

S2_BASE = "https://api.semanticscholar.org/graph/v1"
CROSSREF_BASE = "https://api.crossref.org/works"


def get_s2_api_key(args: argparse.Namespace) -> str | None:
    """Resolve Semantic Scholar API key from args, env, or config."""
    if getattr(args, "s2_api_key", None):
        return args.s2_api_key
    if os.environ.get("S2_API_KEY"):
        return os.environ["S2_API_KEY"]
    return load_config().get("s2_api_key") or None


def s2_paper_id(record: dict[str, Any]) -> str | None:
    """Build a Semantic Scholar paper identifier from a record."""
    doi = compact_space(record.get("doi", ""))
    if doi:
        return f"DOI:{doi}"
    # arXiv IDs without DOI
    if record.get("source") == "arxiv" and record.get("id"):
        return f"ARXIV:{record['id']}"
    # PubMed ID fallback
    if record.get("source") == "pubmed" and record.get("id"):
        return f"PMID:{record['id']}"
    return None


def fetch_s2_batch(
    paper_ids: list[str],
    api_key: str | None,
) -> dict[str, dict[str, Any]]:
    """Fetch citation data from Semantic Scholar batch endpoint.

    Returns a dict mapping paper_id -> {citation_count, influential_citation_count, ...}.
    """
    if not paper_ids:
        return {}
    results: dict[str, dict[str, Any]] = {}
    batch_size = 500
    interval = 0.1 if api_key else 1.0
    fields = "citationCount,influentialCitationCount,referenceCount,publicationTypes,year,externalIds"
    for start in range(0, len(paper_ids), batch_size):
        batch = paper_ids[start : start + batch_size]
        url = f"{S2_BASE}/paper/batch?fields={fields}"
        headers = {"User-Agent": USER_AGENT, "Content-Type": "application/json"}
        if api_key:
            headers["x-api-key"] = api_key
        body = json.dumps({"ids": batch}).encode("utf-8")
        limiter = RateLimiter("semantic-scholar", interval)
        limiter.wait()
        try:
            req = urllib.request.Request(url, data=body, headers=headers, method="POST")
            with workbench_tls.open_url(req, timeout=60) as response:
                charset = response.headers.get_content_charset() or "utf-8"
                data = json.loads(response.read().decode(charset, errors="replace"))
        except urllib.error.HTTPError as exc:
            body_text = exc.read().decode("utf-8", errors="replace")[:500]
            print(f"S2 batch HTTP {exc.code}: {body_text}", file=sys.stderr)
            continue
        except Exception as exc:
            print(f"S2 batch error: {exc}", file=sys.stderr)
            continue
        if not isinstance(data, list):
            continue
        for idx, paper in enumerate(data):
            if not paper or not isinstance(paper, dict):
                continue
            original_id = batch[idx] if idx < len(batch) else None
            if not original_id:
                continue
            results[original_id] = {
                "citation_count": paper.get("citationCount"),
                "influential_citation_count": paper.get("influentialCitationCount"),
                "reference_count": paper.get("referenceCount"),
                "publication_types": paper.get("publicationTypes", []),
                "s2_year": paper.get("year"),
            }
    return results


def fetch_crossref_citation(doi: str, email: str | None) -> dict[str, Any] | None:
    """Fetch citation count from Crossref for a single DOI."""
    if not doi:
        return None
    url = f"{CROSSREF_BASE}/{urllib.parse.quote(doi, safe='')}"
    headers = {"User-Agent": f"{USER_AGENT} mailto:{email}"} if email else {"User-Agent": USER_AGENT}
    limiter = RateLimiter("crossref", 0.5)
    limiter.wait()
    try:
        req = urllib.request.Request(url, headers=headers)
        with workbench_tls.open_url(req, timeout=30) as response:
            charset = response.headers.get_content_charset() or "utf-8"
            data = json.loads(response.read().decode(charset, errors="replace"))
    except Exception as exc:
        print(f"Crossref lookup failed for {doi}: {exc}", file=sys.stderr)
        return None
    message = data.get("message", {})
    return {
        "citation_count": message.get("is-referenced-by-count"),
        "reference_count": message.get("references-count"),
    }


def command_enrich_citations(args: argparse.Namespace) -> None:
    """Enrich ranked records with citation counts from Semantic Scholar / Crossref.

    Citation enrichment does NOT change scores. Re-ranking with citation
    weights is a separate, explicit step via ``merge-rank --citation-weight``.
    """
    data = load_json(args.ranked_json)
    records = data.get("records", [])
    if not records:
        raise ValueError(f"no records found in {args.ranked_json}")

    # Load cache
    cache: dict[str, dict[str, Any]] = {}
    if args.cache and Path(args.cache).exists():
        cache = load_json(args.cache)
        if not isinstance(cache, dict):
            cache = {}

    provider = args.provider or "auto"
    s2_key = get_s2_api_key(args) if provider in ("auto", "semantic-scholar") else None
    email = load_config().get("email") or os.environ.get("CROSSREF_MAILTO")

    # Collect IDs for batch lookup
    s2_ids: list[str] = []
    id_to_record_idx: dict[str, int] = {}
    for idx, record in enumerate(records):
        pid = s2_paper_id(record)
        if pid:
            s2_ids.append(pid)
            id_to_record_idx[pid] = idx

    # Semantic Scholar batch
    s2_results: dict[str, dict[str, Any]] = {}
    if provider in ("auto", "semantic-scholar") and s2_ids:
        # Filter out cached IDs
        uncached_ids = [pid for pid in s2_ids if pid not in cache]
        if uncached_ids:
            print(f"Fetching citation data from Semantic Scholar ({len(uncached_ids)} papers)...", file=sys.stderr)
            s2_results = fetch_s2_batch(uncached_ids, s2_key)
            # Update cache
            for pid, citation_data in s2_results.items():
                cache[pid] = citation_data
        # Merge cached results
        for pid in s2_ids:
            if pid in cache and pid not in s2_results:
                s2_results[pid] = cache[pid]

    # Apply citation data to records
    enriched_records = []
    s2_hit_count = 0
    crossref_hit_count = 0
    for idx, record in enumerate(records):
        result = dict(record)
        pid = s2_paper_id(record)
        citation: dict[str, Any] | None = None

        # Try Semantic Scholar first
        if pid and pid in s2_results:
            s2_data = s2_results[pid]
            citation = {
                "provider": "semantic-scholar",
                "citation_count": s2_data.get("citation_count"),
                "influential_citation_count": s2_data.get("influential_citation_count"),
                "reference_count": s2_data.get("reference_count"),
                "retrieved_at": current_date(),
            }
            s2_hit_count += 1

        # Crossref fallback
        if citation is None and provider in ("auto", "crossref"):
            doi = compact_space(record.get("doi", ""))
            if doi:
                # Check cache first
                cache_key = f"crossref:DOI:{doi}"
                if cache_key in cache:
                    citation = cache[cache_key]
                    crossref_hit_count += 1
                else:
                    cr_data = fetch_crossref_citation(doi, email)
                    if cr_data:
                        citation = {
                            "provider": "crossref",
                            "citation_count": cr_data.get("citation_count"),
                            "influential_citation_count": None,
                            "reference_count": cr_data.get("reference_count"),
                            "retrieved_at": current_date(),
                        }
                        cache[cache_key] = citation
                        crossref_hit_count += 1

        if citation is not None:
            result["citation"] = citation
        else:
            result["citation"] = None
            result["citation_lookup_failed"] = True

        enriched_records.append(result)

    # Save cache
    if args.cache:
        write_json(args.cache, cache)

    data["records"] = enriched_records
    data["citation_enrichment"] = {
        "provider_preference": provider,
        "s2_hits": s2_hit_count,
        "crossref_hits": crossref_hit_count,
        "total_records": len(records),
        "lookup_failures": sum(1 for r in enriched_records if r.get("citation_lookup_failed")),
        "cache_path": str(args.cache) if args.cache else None,
    }
    write_json(args.output, data)
    if args.csv:
        write_csv(
            args.csv,
            enriched_records,
            extra_fields=[
                ("citation_count", lambda r: str(r.get("citation", {}).get("citation_count", "") or "")),
                ("influential_citation_count", lambda r: str(r.get("citation", {}).get("influential_citation_count", "") or "")),
                ("citation_provider", lambda r: r.get("citation", {}).get("provider", "")),
            ],
        )
    print(f"Success! Citation-enriched records written to: {args.output}")
    print(f"  Semantic Scholar hits: {s2_hit_count}, Crossref hits: {crossref_hit_count}", file=sys.stderr)


# ---------------------------------------------------------------------------
# Core-conclusion extraction (scaffold/apply)
# ---------------------------------------------------------------------------

CONCLUSION_SCAFFOLD_INSTRUCTIONS = (
    "For each item below, fill the following fields from the saved abstract:\n"
    "- core_conclusion: a single sentence (≤30 words) stating the paper's main finding.\n"
    "- method: a short label for the study method (e.g., 'RCT', 'cohort', 'in vitro', "
    "'computational', 'review', 'meta-analysis'). Use 'unknown' if not determinable.\n"
    "- confidence: one of 'high', 'medium', 'low' — your confidence that the conclusion "
    "accurately reflects the abstract. Default to 'medium' if uncertain.\n"
    "Write your filled JSON back to the same file path. Do not fabricate findings not "
    "present in the abstract."
)


def command_extract_conclusions(args: argparse.Namespace) -> None:
    """Extract core conclusions from paper abstracts (scaffold/apply two-step).

    scaffold: emit a JSON skeleton with abstracts for the agent (LLM) to fill.
    apply: merge the filled conclusions back into ranked records.
    """
    mode = args.mode

    if mode == "scaffold":
        data = load_json(args.ranked_json)
        records = data.get("records", [])[: args.top_n]
        items = []
        for record in records:
            items.append(
                {
                    "rank": record.get("rank"),
                    "id": record.get("id", ""),
                    "doi": record.get("doi", ""),
                    "title": record.get("title", ""),
                    "abstract": record.get("abstract", ""),
                    "core_conclusion": None,
                    "method": None,
                    "confidence": None,
                }
            )
        scaffold = {
            "task": "extract core conclusions",
            "question": data.get("query_plan", {}).get("question", "") if isinstance(data.get("query_plan"), dict) else "",
            "items": items,
            "instructions": CONCLUSION_SCAFFOLD_INSTRUCTIONS,
        }
        write_json(args.output, scaffold)
        print(f"Success! Conclusion scaffold written to: {args.output}")

    elif mode == "apply":
        if not args.scaffold:
            raise ValueError("--scaffold is required when --mode is apply")
        data = load_json(args.ranked_json)
        scaffold = load_json(args.scaffold)
        filled_items = scaffold.get("items", [])
        # Build lookup by (id, doi) for matching
        conclusion_map: dict[str, dict[str, Any]] = {}
        for item in filled_items:
            key = f"{item.get('id', '')}:{item.get('doi', '')}"
            conclusion_map[key] = {
                "core_conclusion": item.get("core_conclusion"),
                "method": item.get("method"),
                "confidence": item.get("confidence"),
            }
        enriched = []
        for record in data.get("records", []):
            result = dict(record)
            key = f"{record.get('id', '')}:{record.get('doi', '')}"
            conclusion_data = conclusion_map.get(key)
            if conclusion_data and conclusion_data.get("core_conclusion"):
                result["core_conclusion"] = conclusion_data["core_conclusion"]
                result["method"] = conclusion_data.get("method")
                result["confidence"] = conclusion_data.get("confidence")
                result["conclusion_source"] = "abstract-level"
                # Informational only — does not change score
                result.setdefault("score_reasons", []).append("core conclusion extracted (abstract-level)")
            else:
                result["core_conclusion"] = None
            enriched.append(result)
        data["records"] = enriched
        data["conclusions_applied_from"] = str(args.scaffold)
        write_json(args.output, data)
        if args.csv:
            write_csv(
                args.csv,
                enriched,
                extra_fields=[
                    ("core_conclusion", lambda r: r.get("core_conclusion") or ""),
                    ("method", lambda r: r.get("method") or ""),
                    ("confidence", lambda r: r.get("confidence") or ""),
                ],
            )
        print(f"Success! Conclusions applied to: {args.output}")

    else:
        raise ValueError(f"unsupported --mode: {mode} (use 'scaffold' or 'apply')")


# ---------------------------------------------------------------------------
# LLM-assisted query expansion (scaffold/apply)
# ---------------------------------------------------------------------------

EXPANSION_SCAFFOLD_INSTRUCTIONS = (
    "Expand the query terms below using domain knowledge:\n"
    "- synonyms: gene/protein aliases, alternative names, capitalization variants.\n"
    "- mesh_terms: MeSH descriptor terms for diseases, processes, and entities.\n"
    "- related_diseases: broader disease family members (e.g., cardiovascular → "
    "heart failure, MI, cardiomyopathy, atherosclerosis, vascular dysfunction).\n"
    "- exclusions: terms to exclude (e.g., 'mouse' when only human studies needed).\n"
    "- organism: specific organism constraints (e.g., 'human', 'mouse', 'rat').\n"
    "- study_types: desired study types (e.g., 'clinical trial', 'cohort', 'meta-analysis').\n"
    "Preserve the user's original constraints (year range, journal class, etc.).\n"
    "Mark every addition with its source (e.g., 'gene alias', 'MeSH tree', "
    "'disease family expansion'). Write your filled JSON back to the same file path."
)


def command_expand_query(args: argparse.Namespace) -> None:
    """Expand query plan terms with LLM-assisted synonyms and MeSH vocabulary.

    scaffold: emit a JSON skeleton with current terms for the agent to fill.
    apply: merge the filled expansion into the query plan and regenerate queries.
    """
    mode = args.mode

    if mode == "scaffold":
        plan = load_json(args.query_plan)
        scaffold = {
            "task": "expand query terms",
            "question": plan.get("question", ""),
            "current_core_terms": plan.get("core_terms", []),
            "current_constraints": plan.get("constraints", {}),
            "expansion": {
                "synonyms": None,
                "mesh_terms": None,
                "related_diseases": None,
                "exclusions": None,
                "organism": None,
                "study_types": None,
            },
            "instructions": EXPANSION_SCAFFOLD_INSTRUCTIONS,
        }
        write_json(args.output, scaffold)
        print(f"Success! Expansion scaffold written to: {args.output}")

    elif mode == "apply":
        if not args.scaffold:
            raise ValueError("--scaffold is required when --mode is apply")
        plan = load_json(args.query_plan)
        scaffold = load_json(args.scaffold)
        expansion = scaffold.get("expansion", {})

        # Merge expanded terms into the plan
        synonyms = expansion.get("synonyms") or []
        mesh_terms = expansion.get("mesh_terms") or []
        related_diseases = expansion.get("related_diseases") or []
        exclusions = expansion.get("exclusions") or []
        organism = expansion.get("organism")
        study_types = expansion.get("study_types") or []

        # Build expanded_terms list: core_terms + synonyms + related_diseases
        existing = {t.lower() for t in plan.get("core_terms", [])}
        expanded_terms = list(plan.get("core_terms", []))
        for term in synonyms + related_diseases:
            if term.lower() not in existing:
                expanded_terms.append(term)
                existing.add(term.lower())

        # Build exclude_terms
        existing_excl = {t.lower() for t in plan.get("exclude_terms", [])}
        exclude_terms = list(plan.get("exclude_terms", []))
        for term in exclusions:
            if term.lower() not in existing_excl:
                exclude_terms.append(term)
                existing_excl.add(term.lower())

        plan["expanded_terms"] = expanded_terms
        plan["exclude_terms"] = exclude_terms
        plan["mesh_terms"] = mesh_terms
        plan["expansion_detail"] = {
            "synonyms": synonyms,
            "related_diseases": related_diseases,
            "exclusions": exclusions,
            "organism": organism,
            "study_types": study_types,
        }
        plan["expansion_source"] = "llm-assisted"
        plan["expansion_applied_at"] = current_date()

        # Regenerate Boolean queries from expanded terms
        plan["pubmed_query"] = _build_pubmed_query(expanded_terms, exclude_terms, mesh_terms, organism, plan.get("constraints"))
        plan["openalex_query"] = openalex_query_from_pubmed(plan["pubmed_query"]) or compact_space(plan.get("question", ""))
        year_filter = publication_year_filter(plan["pubmed_query"])
        plan["openalex_filters"] = {"publication_year": year_filter} if year_filter else {}
        plan["arxiv_query"] = " ".join(expanded_terms)
        plan["wos_query"] = f"TS=(({' AND '.join(expanded_terms)}))"

        write_json(args.output, plan)
        print(f"Success! Expanded query plan written to: {args.output}")

    else:
        raise ValueError(f"unsupported --mode: {mode} (use 'scaffold' or 'apply')")


def _build_pubmed_query(
    terms: list[str],
    exclude_terms: list[str] | None = None,
    mesh_terms: list[str] | None = None,
    organism: str | None = None,
    constraints: dict[str, Any] | None = None,
) -> str:
    """Build a PubMed Boolean query from expanded terms, MeSH, exclusions, and constraints."""
    # Core term groups: group terms that are synonyms together
    # Simple approach: join all terms with OR within a concept group
    # For now, each term is ANDed (matching current plan behavior)
    term_parts = [f"({term})" for term in terms]
    query = " AND ".join(term_parts)

    # Add MeSH terms as additional OR clauses
    if mesh_terms:
        mesh_clause = " OR ".join(f'"{m}"[MeSH Terms]' for m in mesh_terms)
        query = f"({query}) AND ({mesh_clause})"

    # Add organism constraint
    if organism:
        query = f'{query} AND "{organism}"[Organism]'

    # Add year range constraint
    year_range = (constraints or {}).get("year_range") if constraints else None
    if year_range:
        start = year_range.get("start_year")
        end = year_range.get("end_year")
        if start and end:
            query = f'{query} AND "{start}:{end}"[dp]'

    # Add exclusion terms
    if exclude_terms:
        for excl in exclude_terms:
            query = f'{query} NOT "{excl}"'

    return query


def ranking_terms(args: argparse.Namespace) -> list[str]:
    terms: list[str] = []
    if args.query_plan:
        plan = load_json(args.query_plan)
        for key in ("core_terms", "expanded_terms"):
            value = plan.get(key, [])
            if isinstance(value, dict):
                value = list(value.values())
            for item in value:
                if isinstance(item, list):
                    candidates = item
                else:
                    candidates = [item]
                for candidate in candidates:
                    add_term(terms, str(candidate))
    if args.keywords:
        for term in args.keywords.split(","):
            add_term(terms, term)
    if not terms:
        raise ValueError("merge-rank requires --query-plan or --keywords")
    return terms


def add_term(terms: list[str], term: str) -> None:
    cleaned = compact_space(term)
    if cleaned and cleaned.lower() not in {item.lower() for item in terms}:
        terms.append(cleaned)


def _union_list(base: dict[str, Any], extra: dict[str, Any], key: str) -> None:
    merged = list(base.get(key) or [])
    for item in extra.get(key) or []:
        if item and item not in merged:
            merged.append(item)
    if merged:
        base[key] = merged


def merge_duplicate_records(group: list[dict[str, Any]]) -> dict[str, Any]:
    """Keep one record per paper. PubMed wins field conflicts; empty fields are filled."""
    ordered = sorted(group, key=lambda record: _SOURCE_RANK.get(str(record.get("source") or ""), 9))
    base = dict(ordered[0])
    sources: list[str] = []
    for record in ordered:
        source = str(record.get("source") or "")
        if source and source not in sources:
            sources.append(source)
        for key in ("abstract", "journal", "year", "published", "url", "issn_l"):
            if not base.get(key) and record.get(key):
                base[key] = record[key]
        if not record_doi(base) and record_doi(record):
            base["doi"] = canonical_doi(record.get("doi") or "")
        if not base.get("authors") and record.get("authors"):
            base["authors"] = list(record["authors"])
        for key in ("issns", "journal_abbreviations", "mesh_terms", "article_types"):
            _union_list(base, record, key)
    pmid = ""
    for record in ordered:
        pmid = record_pmid(record)
        if pmid:
            break
    if pmid:
        base["pmid"] = pmid
    if record_doi(base):
        base["doi"] = canonical_doi(base.get("doi") or "")
    if len(sources) > 1:
        base["sources"] = sources
    base["source"] = str(ordered[0].get("source") or base.get("source") or "")
    return base


def deduplicate(records: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Merge records that share a DOI or PMID. Title is the fallback when both are absent."""
    parent = list(range(len(records)))

    def find(index: int) -> int:
        while parent[index] != index:
            parent[index] = parent[parent[index]]
            index = parent[index]
        return index

    def union(left: int, right: int) -> None:
        root_left, root_right = find(left), find(right)
        if root_left != root_right:
            parent[root_right] = root_left

    indexes: dict[str, dict[str, int]] = {"doi": {}, "pmid": {}, "title": {}}

    def link(kind: str, value: str, index: int) -> None:
        if not value:
            return
        owner = indexes[kind].get(value)
        if owner is None:
            indexes[kind][value] = index
        else:
            union(index, owner)

    for index, record in enumerate(records):
        doi = record_doi(record)
        pmid = record_pmid(record)
        link("doi", doi, index)
        link("pmid", pmid, index)
        if not doi and not pmid:
            link("title", title_dedup_key(record.get("title", "")), index)
    groups: dict[int, list[dict[str, Any]]] = {}
    order: list[int] = []
    for index, record in enumerate(records):
        root = find(index)
        if root not in groups:
            groups[root] = []
            order.append(root)
        groups[root].append(record)
    return [merge_duplicate_records(groups[root]) for root in order]


def score_record(record: dict[str, Any], terms: list[str], citation_weight: str = "none") -> dict[str, Any]:
    """Score a record against ranking terms with transparent, auditable scoring.

    Args:
        record: Literature record dict.
        terms: Ranking terms from query plan.
        citation_weight: Citation scoring mode — "none" (default, backward-compatible),
            "log" (log-scaled citation count, cap 5), "bucket" (threshold-based).
    """
    title = record.get("title", "")
    abstract = record.get("abstract", "")
    mesh = " ".join(record.get("mesh_terms", []))
    title_l = title.lower()
    abstract_l = abstract.lower()
    mesh_l = mesh.lower()
    score = 0.0
    reasons: list[str] = []
    for term in terms:
        term_l = term.lower()
        if term_l in title_l:
            score += 6
            reasons.append(f"title matches '{term}'")
        if term_l in abstract_l:
            score += 3
            reasons.append(f"abstract matches '{term}'")
        if mesh_l and term_l in mesh_l:
            score += 2
            reasons.append(f"MeSH matches '{term}'")
    year = record.get("year")
    if isinstance(year, int):
        age = dt.date.today().year - year
        if age <= 5:
            score += 2
            reasons.append("published within 5 years")
        elif age <= 10:
            score += 1
            reasons.append("published within 10 years")
    if record.get("doi"):
        score += 0.5
        reasons.append("DOI available")
    types = " ".join(record.get("article_types", [])).lower()
    if "review" in types:
        score += 1
        reasons.append("review article")

    # Citation-weighted scoring (opt-in, transparent)
    citation = record.get("citation")
    citation_count = citation.get("citation_count") if citation and isinstance(citation, dict) else None
    influential = citation.get("influential_citation_count") if citation and isinstance(citation, dict) else None

    # Informational: always record citation magnitude in reasons (no score change when weight=none)
    if citation_count is not None:
        if citation_weight == "none":
            reasons.append(f"citation count: {citation_count} (not weighted)")
        elif citation_weight == "log":
            import math
            bonus = min(5.0, math.log10(citation_count + 1))
            score += round(bonus, 2)
            reasons.append(f"citation count log-scaled: +{bonus:.2f} ({citation_count} citations)")
        elif citation_weight == "bucket":
            bucket_bonus = 0.0
            if influential is not None and influential >= 10:
                bucket_bonus += 3
                reasons.append(f"influential citations >= 10: +3 ({influential})")
            if citation_count >= 50:
                bucket_bonus += 2
                reasons.append(f"citation count >= 50: +2 ({citation_count})")
            elif citation_count >= 10:
                bucket_bonus += 1
                reasons.append(f"citation count >= 10: +1 ({citation_count})")
            score += bucket_bonus
    elif citation_weight != "none":
        reasons.append("citation data unavailable for weighting")

    result = dict(record)
    result["score"] = round(score, 2)
    result["score_reasons"] = reasons or ["no configured ranking term matched"]
    # Phrase-level 0-1 relevance is recorded separately so the additive score
    # above stays stable for existing callers and tests.
    result.update(search_quality.relevance_breakdown(result, terms))
    return result


def write_csv(
    path: str | Path,
    records: list[dict[str, Any]],
    extra_fields: list[tuple[str, Any]] | None = None,
) -> None:
    """Write ranked records to CSV.

    Args:
        path: Output CSV file path.
        records: Ranked record dicts.
        extra_fields: Optional list of (field_name, extractor) tuples appended
            after the default columns. ``extractor`` is a callable that takes a
            record dict and returns a string value.
    """
    fields = [
        "rank",
        "score",
        "relevance_score",
        "source",
        "year",
        "title",
        "journal",
        "issns",
        "cas_zone",
        "jcr_zone",
        "impact_factor",
        "doi",
        "url",
        "score_reasons",
    ]
    if extra_fields:
        fields = fields + [name for name, _ in extra_fields]
    target = Path(path)
    target.parent.mkdir(parents=True, exist_ok=True)
    with target.open("w", encoding="utf-8", newline="") as handle:
        writer = csv.DictWriter(handle, fieldnames=fields)
        writer.writeheader()
        for record in records:
            row: dict[str, str] = {field: record.get(field, "") for field in fields}
            row["issns"] = "; ".join(record.get("issns", []))
            metrics = record.get("journal_metrics") or {}
            row["cas_zone"] = metrics.get("cas_zone", "")
            row["jcr_zone"] = metrics.get("jcr_zone", "")
            row["impact_factor"] = metrics.get("impact_factor", "")
            row["score_reasons"] = "; ".join(record.get("score_reasons", []))
            if extra_fields:
                for name, extractor in extra_fields:
                    row[name] = extractor(record)
            writer.writerow(row)


def command_merge_rank(args: argparse.Namespace) -> None:
    all_records: list[dict[str, Any]] = []
    source_summaries = []
    for path in args.inputs:
        data = load_json(path)
        records = data.get("records", [])
        all_records.extend(records)
        source_summaries.append(
            {
                "path": path,
                "source": data.get("source"),
                "count": len(records),
                "hit_count": data.get("hit_count"),
                "query": data.get("query") or "",
            }
        )
    terms = ranking_terms(args)
    citation_weight = getattr(args, "citation_weight", "none") or "none"
    deduped = deduplicate(all_records)
    ranked = [score_record(record, terms, citation_weight=citation_weight) for record in deduped]
    baseline_records = None
    baseline_path = getattr(args, "baseline", None)
    if baseline_path:
        baseline_payload = load_json(baseline_path)
        baseline_records = baseline_payload.get("records", baseline_payload if isinstance(baseline_payload, list) else [])
    ranked, delta = search_quality.apply_incremental(ranked, baseline_records)
    ranked = search_quality.sort_ranked(ranked)
    total_before_truncation = len(ranked)
    if total_before_truncation > args.top_n:
        print(
            f"truncated {total_before_truncation} -> {args.top_n} (--top-n)",
            file=sys.stderr,
        )
    output = {
        "created_at": current_date(),
        "query_plan": load_json(args.query_plan) if args.query_plan else None,
        "ranking_terms": terms,
        "citation_weight": citation_weight,
        "sources": source_summaries,
        "input_count": len(all_records),
        "deduplicated_count": len(deduped),
        "top_n": args.top_n,
        "total_before_truncation": total_before_truncation,
        "records": ranked[: args.top_n],
    }
    if delta is not None:
        output["incremental"] = {**delta, "baseline": str(baseline_path)}
    write_json(args.output, output)
    extra_csv: list[tuple[str, Any]] | None = None
    if any(r.get("citation") for r in output["records"]):
        extra_csv = [
            ("citation_count", lambda r: str(r.get("citation", {}).get("citation_count", "") or "")),
            ("influential_citation_count", lambda r: str(r.get("citation", {}).get("influential_citation_count", "") or "")),
            ("citation_provider", lambda r: r.get("citation", {}).get("provider", "")),
        ]
    if args.csv:
        write_csv(args.csv, output["records"], extra_fields=extra_csv)
    print(f"Success! Ranked records written to: {args.output}")


def format_search_filters(plan: dict[str, Any] | None) -> str:
    if not isinstance(plan, dict):
        return "none"
    parts: list[str] = []
    raw_openalex_filters = plan.get("openalex_filters")
    openalex_filters = raw_openalex_filters if isinstance(raw_openalex_filters, dict) else {}
    if openalex_filters.get("publication_year"):
        parts.append(f"OpenAlex publication_year:{openalex_filters['publication_year']}")
    raw_journal = plan.get("journal_filters")
    journal = raw_journal if isinstance(raw_journal, dict) else {}
    if journal.get("cas_zones"):
        parts.append("CAS zones: " + ", ".join(str(zone) for zone in journal["cas_zones"]))
    if journal.get("jcr_zones"):
        parts.append("JCR zones: " + ", ".join(str(zone) for zone in journal["jcr_zones"]))
    if journal.get("if_min") is not None:
        parts.append(f"IF >= {journal['if_min']}")
    if journal.get("if_max") is not None:
        parts.append(f"IF <= {journal['if_max']}")
    if journal.get("filter_to_matches"):
        parts.append("keep journal-metric matches only")
    return "; ".join(parts) if parts else "none"


def priority_key(value: str) -> str:
    """Normalize DOI/PMID aliases without changing canonical DOI-first IDs."""
    key = value.strip()
    pmid = re.fullmatch(r"(?:pmid:\s*)?(\d+)", key, flags=re.IGNORECASE)
    if pmid:
        return f"pmid:{pmid.group(1)}"
    doi = re.sub(r"^https?://(dx\.)?doi\.org/", "", key.lower())
    doi = re.sub(r"^doi:\s*", "", doi).rstrip(" .")
    return f"doi:{doi}" if re.match(r"^10\.\d+/", doi) else key


def priority_aliases(record: dict[str, Any]) -> set[str]:
    aliases = {easyscholar_stable_evidence_id(record)}
    doi = record.get("doi") or record.get("DOI")
    if doi:
        aliases.add(priority_key(str(doi)))
    pmid = record.get("pmid") or record.get("PMID") or record.get("pubmed_id")
    pmid_match = re.search(r"\d+", str(pmid or ""))
    if pmid_match:
        aliases.add(f"pmid:{pmid_match.group(0)}")
    return aliases


def load_priority_levels(path: str | Path | None, records: list[dict[str, Any]] | None = None) -> dict[str, int]:
    if not path or not Path(path).exists():
        return {}
    data = load_json(path)
    recommendations = data.get("recommendations") if isinstance(data, dict) else None
    if not isinstance(recommendations, dict):
        return {}
    levels: dict[str, int] = {}
    for evidence_id, value in recommendations.items():
        if isinstance(value, dict) and value.get("priority") in (2, 3):
            key = priority_key(str(evidence_id))
            if key in levels and levels[key] != value["priority"]:
                raise ValueError(f"conflicting priority aliases: {evidence_id}")
            levels[key] = int(value["priority"])
    if records is not None:
        aliases: dict[str, set[str]] = {}
        for record in records:
            canonical = easyscholar_stable_evidence_id(record)
            for alias in priority_aliases(record):
                aliases.setdefault(alias, set()).add(canonical)
        resolved: dict[str, int] = {}
        for key, level in levels.items():
            ids = aliases.get(key, set())
            if not ids:
                print(f"Warning: unmatched priority recommendation key: {key}", file=sys.stderr)
                continue
            if len(ids) != 1:
                raise ValueError(f"ambiguous priority recommendation: {key}")
            canonical = next(iter(ids))
            if canonical in resolved and resolved[canonical] != level:
                raise ValueError(f"conflicting priority aliases for {canonical}")
            resolved[canonical] = level
        return resolved
    return levels


def priority_level(record: dict[str, Any], levels: dict[str, int]) -> int:
    try:
        aliases = priority_aliases(record)
    except ValueError:
        return 1
    matches = {level for key, level in levels.items() if priority_key(key) in aliases}
    if len(matches) > 1:
        raise ValueError("conflicting priority aliases for evidence record")
    return next(iter(matches), 1)


# --- draft priority recommendations -----------------------------------------

PRIORITY_3_RELEVANCE = 0.5
PRIORITY_3_SCORE_RATIO = 0.5
PRIORITY_2_RELEVANCE = 0.25
PRIORITY_3_CAP = 5
PRIORITY_2_CAP = 10
PRIORITY_REVIEW_DEPTHS = ("metadata", "abstract", "mixed", "full-text")


def project_scope_slug(value: str) -> str:
    """Same slug normalization literature-manager uses for project names."""
    return re.sub(r"[^a-z0-9]+", "-", str(value).strip().lower()).strip("-")


def is_review_type(record: dict[str, Any]) -> bool:
    types = " ".join(str(item) for item in (record.get("article_types") or []))
    return "review" in types.lower()


def recommend_priorities(
    records: list[dict[str, Any]],
    *,
    max_priority_3: int = PRIORITY_3_CAP,
    max_priority_2: int = PRIORITY_2_CAP,
) -> dict[str, dict[str, Any]]:
    """Propose a compact draft of Priority 2 and 3 reading recommendations.

    Deterministic, transparent heuristic over the ranked records (already
    sorted by additive score with relevance as tie-break):

    - Priority 3 ("directly addresses the question"), capped at
      ``max_priority_3``: records with phrase-level ``relevance_score`` >= 0.5
      and an additive ``score`` >= half the best score in the run. A record
      whose ``identity.status`` is ``mismatch`` is never promoted to 3.
    - Priority 2 ("clearly relevant support"), capped at ``max_priority_2``:
      remaining records with ``relevance_score`` >= 0.25 or an additive
      ``score`` >= half the best score. Review-type articles get
      ``high-value-review``; others get ``important-evidence``.
    - When no record carries ``relevance_score`` (older ranked files), the
      fallback stays at Priority 2: the additive score alone cannot claim a
      direct question match.

    Keys are canonical stable evidence IDs (DOI first, then PMID, then the
    existing stable id). Records without a stable identifier or title are
    skipped with a warning. This is a draft the user or agent edits; it does
    not replace human judgment.
    """
    top_score = max((float(record.get("score") or 0.0) for record in records), default=0.0)
    recommendations: dict[str, dict[str, Any]] = {}
    count_3 = 0
    count_2 = 0
    for record in records:
        try:
            evidence_id = easyscholar_stable_evidence_id(record)
        except ValueError as exc:
            print(f"Warning: skipping record without a stable evidence ID: {exc}", file=sys.stderr)
            continue
        relevance = float(record.get("relevance_score") or 0.0)
        score = float(record.get("score") or 0.0)
        status = (record.get("identity") or {}).get("status")
        strong_score = top_score > 0 and score >= PRIORITY_3_SCORE_RATIO * top_score
        if (
            count_3 < max_priority_3
            and relevance >= PRIORITY_3_RELEVANCE
            and strong_score
            and status != "mismatch"
        ):
            reason = "direct-question-match" if relevance >= 0.75 else "essential-for-question"
            recommendations[evidence_id] = {"priority": 3, "reason_codes": [reason]}
            count_3 += 1
        elif count_2 < max_priority_2 and (relevance >= PRIORITY_2_RELEVANCE or strong_score):
            reason = "high-value-review" if is_review_type(record) else "important-evidence"
            recommendations[evidence_id] = {"priority": 2, "reason_codes": [reason]}
            count_2 += 1
    return recommendations


def write_priority_recommendations(
    ranked_json: str | Path,
    output: str | Path,
    *,
    scope: str,
    review_depth: str,
    max_priority_3: int = PRIORITY_3_CAP,
    max_priority_2: int = PRIORITY_2_CAP,
) -> dict[str, dict[str, Any]]:
    """Write a valid priority_recommendations.json draft for ranked evidence."""
    data = load_json(ranked_json)
    records = data.get("records") if isinstance(data, dict) else None
    if not isinstance(records, list):
        raise ValueError(f"{ranked_json} must contain a records list")
    recommendations = recommend_priorities(
        records,
        max_priority_3=max_priority_3,
        max_priority_2=max_priority_2,
    )
    payload = {
        "schema_version": "1.0",
        "artifact_type": "literature-priority-recommendations",
        "scope": scope,
        "review_depth": review_depth,
        "default_for_selected": 1,
        "recommendations": recommendations,
    }
    write_json(output, payload)
    return payload


def command_recommend_priority(args: argparse.Namespace) -> None:
    """Propose which papers to read first; the draft is meant to be edited."""
    scope = str(getattr(args, "scope", "") or "").strip()
    if not scope:
        derived = project_scope_slug(Path(args.ranked_json).parent.name)
        if not derived:
            raise ValueError("--scope is required when the ranked file's directory name has no letters or numbers")
        scope = derived
    else:
        scope = project_scope_slug(scope)
        if not scope:
            raise ValueError("--scope must contain at least one letter or number")
    output = getattr(args, "output", None) or str(Path(args.ranked_json).parent / "priority_recommendations.json")
    payload = write_priority_recommendations(
        args.ranked_json,
        output,
        scope=scope,
        review_depth=str(getattr(args, "review_depth", "abstract") or "abstract"),
        max_priority_3=int(getattr(args, "max_priority_3", PRIORITY_3_CAP)),
        max_priority_2=int(getattr(args, "max_priority_2", PRIORITY_2_CAP)),
    )
    recommendations = payload["recommendations"]
    counts: dict[int, int] = {}
    for value in recommendations.values():
        counts[value["priority"]] = counts.get(value["priority"], 0) + 1
    print(
        f"Success! Draft priority recommendations written to: {output} "
        f"(scope={scope}, priority 3: {counts.get(3, 0)}, priority 2: {counts.get(2, 0)})"
    )
    print(
        "This is a deterministic draft from relevance_score and score, not a final judgment; "
        "edit it freely, then re-run render-report so the Priority column matches."
    )


def inline_code(value: str) -> str:
    return "`" + str(value).replace("`", "'") + "`"


def render_problem_decomposition(plan: dict[str, Any]) -> list[str]:
    decomposition = plan.get("problem_decomposition")
    if not decomposition:
        return []
    lines = ["## Problem decomposition", ""]
    for concept in decomposition["concepts"]:
        label = escape_md(concept["label"])
        role = escape_md(concept["role"])
        terms = ", ".join(
            f"{inline_code(term['text'])} ({'MeSH' if term['kind'] == 'mesh' else 'free text'})"
            for term in concept["terms"]
        )
        lines.extend([f"- **{label}** ({role}, {inline_code(concept['id'])})", f"  - {terms}"])
    degraded = {item["source"] for item in plan.get("source_routing", {}).get("degraded", [])}
    for source, coverage in plan.get("query_concepts", {}).items():
        ids = ", ".join(inline_code(match["concept_id"]) for match in coverage)
        status = " (attempted)" if source in degraded else ""
        lines.append(f"- Concepts in the {SOURCE_DISPLAY[source]} query{status} — {ids}")
    return [*lines, ""]


def format_databases_line(plan: dict[str, Any] | None, sources: list[dict[str, Any]]) -> str:
    """Databases that actually ran, with skipped sources called out explicitly."""
    succeeded = list(plan.get("sources_succeeded") or []) if plan else []
    failed = list(plan.get("sources_failed") or []) if plan else []
    if succeeded or failed:
        labels = [SOURCE_DISPLAY.get(str(src), str(src)) for src in succeeded]
        skipped = []
        for item in failed:
            if not isinstance(item, dict):
                continue
            src = str(item.get("source") or "unknown")
            reason = str(item.get("reason") or "skipped")
            skipped.append(f"{SOURCE_DISPLAY.get(src, src)} skipped: {reason}")
        if labels and skipped:
            return f"{', '.join(labels)} ({'; '.join(skipped)})"
        if labels:
            return ", ".join(labels)
        return f"None ({'; '.join(skipped)})" if skipped else "Not recorded"
    names: list[str] = []
    for item in sources:
        label = SOURCE_DISPLAY.get(str(item.get("source") or ""), str(item.get("source") or "unknown"))
        if label not in names:
            names.append(label)
    return ", ".join(names) if names else "Not recorded"


def format_limitations_line(plan: dict[str, Any] | None) -> str:
    """Real run constraints only; no fixed boilerplate."""
    bits: list[str] = []
    if plan:
        limits = plan.get("limits") if isinstance(plan.get("limits"), dict) else {}
        per_source = limits.get("per_source_retrieval")
        if per_source:
            bits.append(f"Capped at {per_source} records per database")
        selected = limits.get("ranked_top_n")
        if selected:
            bits.append(f"{selected} selected after ranking")
        for item in plan.get("sources_failed") or []:
            if not isinstance(item, dict):
                continue
            src = str(item.get("source") or "unknown")
            reason = str(item.get("reason") or "skipped")
            bits.append(f"{SOURCE_DISPLAY.get(src, src)} skipped: {reason}")
        filters = format_search_filters(plan)
        if filters and filters != "none":
            bits.append(f"Filters: {filters}")
    return "; ".join(bits) if bits else LIMITATIONS_PENDING


def report_metric_cells(record: dict[str, Any]) -> tuple[str, str, str]:
    """IF, JCR, and CAS for the selected-papers table. Empty when unknown."""
    metrics = record.get("journal_metrics") if isinstance(record.get("journal_metrics"), dict) else {}
    impact = str(metrics.get("impact_factor") or "").strip()
    jcr = str(metrics.get("jcr_zone") or "").strip()
    cas = str(metrics.get("cas_zone") or "").strip()
    official = record.get("easyscholar") if isinstance(record.get("easyscholar"), dict) else {}
    rank = official.get("official_rank") if isinstance(official.get("official_rank"), dict) else {}
    buckets = [rank[name] for name in ("all", "select") if isinstance(rank.get(name), dict)]

    def first(keys: tuple[str, ...]) -> str:
        for bucket in buckets:
            for key in keys:
                value = bucket.get(key)
                if value is not None and str(value).strip():
                    return str(value).strip()
        return ""

    if not impact:
        impact = first(("sciif", "if", "impact_factor"))
    if not jcr:
        jcr = first(("sci", "ssci", "scie", "esci"))
    if not cas:
        cas = first(("sciUp", "sciBase"))
    return escape_md(impact), escape_md(jcr), escape_md(cas)


def command_render_report(args: argparse.Namespace) -> None:
    """Write the deterministic search record. No synthesis prose."""
    data = load_json(args.ranked_json)
    records = data.get("records", [])[: args.top_n]
    plan = data.get("query_plan") if isinstance(data.get("query_plan"), dict) else None
    sibling_plan = Path(args.ranked_json).parent / "search_plan.json"
    if sibling_plan.exists():
        try:
            loaded = load_json(sibling_plan)
            if isinstance(loaded, dict):
                # Prefer the on-disk search plan (queries, source status, limits).
                plan = {**(plan or {}), **loaded}
        except Exception as exc:
            print(f"WARNING: could not read {sibling_plan}: {exc}", file=sys.stderr)
    searched = data.get("created_at") or (plan or {}).get("created_at") or current_date()
    sources = data.get("sources") or []
    pubmed_query = str(plan.get("pubmed_query") or "") if plan else ""
    openalex_query = str(plan.get("openalex_query") or "") if plan else ""
    for item in sources:
        if item.get("source") == "pubmed" and not pubmed_query:
            pubmed_query = str(item.get("query") or "")
        if item.get("source") == "openalex" and not openalex_query:
            openalex_query = str(item.get("query") or "")
    limits = plan.get("limits") if plan and isinstance(plan.get("limits"), dict) else {}
    per_source = limits.get("per_source_retrieval")
    selected_cap = limits.get("ranked_top_n", args.top_n)
    if per_source:
        limits_text = f"{per_source} records per database; {selected_cap} selected after ranking"
    else:
        limits_text = f"{selected_cap} selected after ranking"
    priority_path = getattr(args, "priority_recommendations", None)
    if not priority_path:
        sibling = Path(args.ranked_json).parent / "priority_recommendations.json"
        if sibling.exists():
            priority_path = sibling
    levels = load_priority_levels(priority_path, data.get("records", []))
    # Empty recommendations mean every paper would show Priority 1 — omit the column
    # rather than implying a reviewed priority judgment.
    show_priority = bool(levels)
    header = (
        "| Rank | Title | Journal | Year | PMID | DOI | IF | JCR | CAS | Priority | Identity |"
        if show_priority
        else "| Rank | Title | Journal | Year | PMID | DOI | IF | JCR | CAS | Identity |"
    )
    divider = (
        "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |"
        if show_priority
        else "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |"
    )
    databases_line = format_databases_line(plan, sources if isinstance(sources, list) else [])
    openalex_failed = any(
        isinstance(item, dict) and item.get("source") == "openalex"
        for item in (plan.get("sources_failed") or [] if plan else [])
    )
    if openalex_query:
        openalex_query_line = f"- OpenAlex query: {inline_code(openalex_query)}"
    elif openalex_failed:
        openalex_query_line = "- OpenAlex query: not used"
    else:
        openalex_query_line = "- OpenAlex query: not used"
    lines = [
        "# Literature search record",
        "",
        "## Question",
        args.question,
        "",
        *render_problem_decomposition(plan or {}),
        "## Search",
        f"- Date: {searched}",
        f"- Databases: {databases_line}",
        f"- PubMed query: {inline_code(pubmed_query)}" if pubmed_query else "- PubMed query: not recorded",
        openalex_query_line,
        f"- Limits: {limits_text}",
        f"- Filters: {format_search_filters(plan)}",
        "",
        "## Counts",
    ]
    for item in sources:
        label = SOURCE_DISPLAY.get(str(item.get("source") or ""), str(item.get("source") or "unknown"))
        retrieved = item.get("count")
        retrieved_text = "NA" if retrieved is None else str(retrieved)
        hits = item.get("hit_count")
        if hits is None:
            lines.append(f"- {label}: {retrieved_text} retrieved")
        else:
            lines.append(f"- {label}: {hits} hits, {retrieved_text} retrieved")
    for item in (plan.get("sources_failed") or [] if plan else []):
        if not isinstance(item, dict):
            continue
        src = str(item.get("source") or "")
        if any(str(entry.get("source") or "") == src for entry in sources):
            continue
        label = SOURCE_DISPLAY.get(src, src or "unknown")
        lines.append(f"- {label}: skipped ({item.get('reason') or 'unknown'})")
    lines.extend(
        [
            f"- Combined before deduplication: {data.get('input_count', 'NA')}",
            f"- After DOI/PMID deduplication: {data.get('deduplicated_count', 'NA')}",
            f"- Selected: {len(records)}",
            "",
        ]
    )
    incremental = data.get("incremental") or {}
    counts = incremental.get("counts") if isinstance(incremental, dict) else None
    if counts:
        lines.extend(
            [
                "## Incremental",
                f"- Baseline: {incremental.get('baseline') or 'previous run'}",
                f"- Added: {counts.get('added', 0)}",
                f"- Updated: {counts.get('updated', 0)}",
                f"- Unchanged: {counts.get('unchanged', 0)}",
                f"- Dropped since baseline: {counts.get('dropped', 0)}",
                "Changed records are also written to ranked_changed.json for a follow-up import.",
                "",
            ]
        )
    identity = data.get("identity_verification") or {}
    identity_counts = identity.get("counts") if isinstance(identity, dict) else None
    if identity_counts:
        lines.extend(
            [
                "## Identity verification",
                f"- Verified: {identity_counts.get('verified', 0)}",
                f"- Partial: {identity_counts.get('partial', 0)}",
                f"- Mismatch: {identity_counts.get('mismatch', 0)}",
                f"- Not found: {identity_counts.get('not_found', 0)}",
                f"- Unchecked: {identity_counts.get('unchecked', 0)}",
                "DOI and PMID were checked against PubMed / NCBI ID Converter / Crossref. Mismatches are kept, flagged, and ranked lower.",
                "",
            ]
        )
    lines.extend(["## Selected papers", header, divider])
    for record in records:
        row = [
            str(record.get("rank", "")),
            escape_md(record.get("title") or ""),
            escape_md(record.get("journal") or ""),
            str(record.get("year") or ""),
            record_pmid(record),
            escape_md(canonical_doi(record.get("doi") or "")),
            *report_metric_cells(record),
        ]
        if show_priority:
            row.append(str(priority_level(record, levels)))
        row.append(str((record.get("identity") or {}).get("status") or ""))
        lines.append("| " + " | ".join(row) + " |")
    lines.extend(["", "## Limitations", format_limitations_line(plan), ""])
    Path(args.output).write_text("\n".join(lines), encoding="utf-8")
    print(f"Success! Search record written to: {args.output}")



def load_baseline_records(args: argparse.Namespace, output_dir: Path) -> tuple[list[dict[str, Any]] | None, Path | None]:
    """Load the previous ranked run, if any, before this review overwrites it."""
    explicit = getattr(args, "baseline", None)
    existing = output_dir / "ranked_all.json"
    path = Path(explicit) if explicit else (existing if existing.exists() else None)
    if path is None:
        return None, None
    try:
        payload = load_json(path)
    except Exception as exc:
        print(f"WARNING: could not read baseline {path}: {exc}", file=sys.stderr)
        return None, None
    records = payload.get("records", payload if isinstance(payload, list) else [])
    if not isinstance(records, list):
        return None, None
    if path.resolve() == existing.resolve() and existing.exists():
        write_json(output_dir / "ranked_all.prev.json", payload)
    return records, path


def run_enrichment_on_changed(ranked_path: Path, enrich) -> None:
    """Skip citation/journal enrichment for records unchanged since the baseline."""
    data = load_json(ranked_path)
    records = list(data.get("records") or [])
    unchanged = [record for record in records if record.get("incremental") == search_quality.INCREMENTAL_UNCHANGED]
    if not unchanged:
        enrich()
        return
    changed = [record for record in records if record.get("incremental") != search_quality.INCREMENTAL_UNCHANGED]
    if not changed:
        return
    data["records"] = changed
    write_json(ranked_path, data)
    enrich()
    enriched = load_json(ranked_path).get("records") or []
    by_id = {}
    for record in enriched:
        try:
            by_id[search_quality.stable_evidence_id(record)] = record
        except ValueError:
            continue
    merged: list[dict[str, Any]] = []
    for record in records:
        try:
            evidence_id = search_quality.stable_evidence_id(record)
        except ValueError:
            merged.append(record)
            continue
        merged.append(by_id.get(evidence_id, record))
    data = load_json(ranked_path)
    data["records"] = merged
    write_json(ranked_path, data)


def write_incremental_artifacts(output_dir: Path, payload: dict[str, Any], delta: dict[str, Any] | None) -> None:
    if not delta:
        return
    write_json(output_dir / "incremental_delta.json", delta)
    changed = [
        record
        for record in payload.get("records") or []
        if record.get("incremental") in {search_quality.INCREMENTAL_ADDED, search_quality.INCREMENTAL_UPDATED}
    ]
    changed_payload = dict(payload)
    changed_payload["records"] = changed
    changed_payload["incremental"] = delta
    write_json(output_dir / "ranked_changed.json", changed_payload)


def apply_identity_verification(records: list[dict[str, Any]], args: argparse.Namespace) -> tuple[list[dict[str, Any]], dict[str, Any] | None]:
    if getattr(args, "no_verify", False):
        return records, None
    cache_path = getattr(args, "verify_cache", None)
    cache: dict[str, Any] = {}
    if cache_path and Path(cache_path).exists():
        try:
            loaded = load_json(cache_path)
            if isinstance(loaded, dict):
                cache = loaded
        except Exception as exc:
            print(f"WARNING: could not read verify cache {cache_path}: {exc}", file=sys.stderr)
    try:
        annotated, summary = search_quality.verify_records(
            records,
            request_text,
            api_key=getattr(args, "api_key", None),
            check_crossref=True,
            cache=cache,
        )
    except Exception as exc:
        print(f"WARNING: identity verification failed ({exc}); continuing without it.", file=sys.stderr)
        return records, None
    annotated = [search_quality.apply_identity_penalty(record) for record in annotated]
    annotated = search_quality.sort_ranked(annotated)
    if cache_path:
        write_json(cache_path, cache)
    return annotated, summary


def command_verify_identities(args: argparse.Namespace) -> None:
    payload = load_json(args.ranked_json)
    records = list(payload.get("records") or [])
    annotated, summary = apply_identity_verification(records, args)
    payload["records"] = annotated
    if summary is not None:
        payload["identity_verification"] = summary
    target = args.output or args.ranked_json
    write_json(target, payload)
    if summary is None:
        print(f"Identity verification skipped; wrote {target}")
        return
    counts = summary.get("counts") or {}
    print(
        "Success! Identity verification: "
        + ", ".join(f"{name}={counts.get(name, 0)}" for name in ("verified", "partial", "mismatch", "not_found", "unchecked"))
        + f"; wrote {target}"
    )


def command_review(args: argparse.Namespace) -> None:
    """Run the common PubMed-first retrieval, ranking, and report workflow."""
    journal_metrics = None if getattr(args, "no_journal_metrics", False) else (
        args.journal_metrics or str(DEFAULT_JOURNAL_METRICS)
    )
    quality_filters = (
        args.filter_journals
        or args.cas_zones
        or args.jcr_zones
        or args.if_min is not None
        or args.if_max is not None
    )
    if quality_filters and not journal_metrics:
        raise ValueError("journal quality filters require --journal-metrics")

    output_dir = Path(args.output)
    search_plan_path = output_dir / "search_plan.json"
    ranked_path = output_dir / "ranked_all.json"
    csv_path = output_dir / "ranked_all.csv"
    report_path = output_dir / "report.md"

    plan = build_query_plan(args.question)
    if args.pubmed_query:
        plan["pubmed_query"] = compact_space(args.pubmed_query)
        plan["screening_notes"].append("PubMed query was supplied explicitly to the review command.")
    decomposition_path = getattr(args, "decomposition_json", None)
    if decomposition_path:
        if not compact_space(args.pubmed_query):
            raise ValueError("--decomposition-json requires an explicit --pubmed-query")
        decomposition = load_problem_decomposition(decomposition_path)
        plan["problem_decomposition"] = decomposition
        plan["query_concepts"] = {"pubmed": trace_query_concepts("pubmed", plan["pubmed_query"], decomposition)}
    openalex_key = get_openalex_api_key(args)
    skip_openalex = bool(getattr(args, "no_openalex", False))
    use_openalex = bool(openalex_key) and not skip_openalex
    openalex_skip_reason = None
    if skip_openalex:
        openalex_skip_reason = "skipped by --no-openalex"
    elif not openalex_key:
        openalex_skip_reason = "no API key"
    openalex_query = ""
    year_filter = ""
    if use_openalex:
        openalex_query = compact_space(getattr(args, "openalex_query", "") or "")
        if not openalex_query:
            openalex_query = openalex_query_from_pubmed(plan["pubmed_query"])
        if not openalex_query and not decomposition_path:
            openalex_query = compact_space(args.question)
        if decomposition_path:
            openalex_query = normalize_openalex_query(openalex_query)
            plan["query_concepts"]["openalex"] = trace_query_concepts("openalex", openalex_query, decomposition)
        year_filter = publication_year_filter(plan["pubmed_query"]) or ""
        plan["openalex_query"] = openalex_query
        plan["openalex_filters"] = {"publication_year": year_filter} if year_filter else {}
        plan["openalex_api_key"] = True
    else:
        plan["openalex_query"] = ""
        plan["openalex_filters"] = {}
        plan["openalex_api_key"] = False
        if openalex_skip_reason == "no API key":
            plan["screening_notes"].append(
                "OpenAlex was skipped because OPENALEX_API_KEY is not configured; this review is PubMed-only."
            )
    # OpenAlex is always part of the default multi-db attempt unless --no-openalex.
    sources_attempted = ["pubmed"]
    if not skip_openalex:
        sources_attempted.append("openalex")
    if args.arxiv:
        sources_attempted.append("arxiv")
    if args.wos_export:
        sources_attempted.append("web-of-science-official-export")
    enabled_sources = ["pubmed"]
    if use_openalex:
        enabled_sources.append("openalex")
    if args.arxiv:
        enabled_sources.append("arxiv")
    if args.wos_export:
        enabled_sources.append("web-of-science-official-export")
    sources_succeeded: list[str] = []
    sources_failed: list[dict[str, str]] = []
    if openalex_skip_reason and not skip_openalex:
        sources_failed.append({"source": "openalex", "reason": openalex_skip_reason})
    plan["workflow"] = "default-retrieval-review" if use_openalex else "common-pubmed-first-review"
    plan["source_routing"] = {
        "enabled": enabled_sources,
        "pubmed_first": True,
        "openalex_default": use_openalex,
        "arxiv_conditional": bool(args.arxiv),
        "web_of_science_export_conditional": bool(args.wos_export),
    }
    plan["sources_attempted"] = list(sources_attempted)
    plan["sources_succeeded"] = list(sources_succeeded)
    plan["sources_failed"] = list(sources_failed)
    plan["limits"] = {"per_source_retrieval": args.limit, "ranked_top_n": args.top_n}
    plan["conditional_enrichment"] = {
        "citation_provider": args.citation_provider,
        "journal_metrics_enabled": bool(journal_metrics),
        "journal_metrics_source": "bundled-jcr-2025" if journal_metrics == str(DEFAULT_JOURNAL_METRICS) else "user-override",
        "easyscholar_enabled": bool(getattr(args, "easyscholar", False)),
        "easyscholar_api_key_configured": bool(get_easyscholar_api_key(args)),
    }
    plan["journal_filters"] = {
        "cas_zones": args.cas_zones or [],
        "jcr_zones": args.jcr_zones or [],
        "if_min": args.if_min,
        "if_max": args.if_max,
        "filter_to_matches": bool(args.filter_journals),
    }
    write_json(search_plan_path, plan)

    baseline_records, baseline_path = load_baseline_records(args, output_dir)

    with tempfile.TemporaryDirectory(prefix="academic-review-") as temporary:
        temporary_dir = Path(temporary)
        source_files: list[str] = []

        pubmed_path = temporary_dir / "pubmed.json"
        command_search_pubmed(
            argparse.Namespace(
                query=None,
                query_json=str(search_plan_path),
                query_field="pubmed_query",
                limit=args.limit,
                output=str(pubmed_path),
                api_key=args.api_key,
            )
        )
        source_files.append(str(pubmed_path))
        sources_succeeded.append("pubmed")

        if use_openalex:
            openalex_path = temporary_dir / "openalex.json"
            try:
                command_search_openalex(
                    argparse.Namespace(
                        query=openalex_query,
                        limit=args.limit,
                        output=str(openalex_path),
                        publication_year=year_filter or None,
                        openalex_api_key=getattr(args, "openalex_api_key", None),
                    )
                )
                source_files.append(str(openalex_path))
                sources_succeeded.append("openalex")
            except (RateLimitError, RuntimeError, OSError, ValueError) as exc:
                # OpenAlex is a supplementary source: a rate limit or outage must
                # not throw away the PubMed results that already came back.
                kind = "rate limit (HTTP 429)" if isinstance(exc, RateLimitError) else "error"
                warning = (
                    f"OpenAlex {kind}; continuing with PubMed results only. "
                    "Re-run later or pass --no-openalex to skip it."
                )
                print(f"WARNING: {warning} ({exc})", file=sys.stderr)
                plan["source_routing"]["enabled"] = [s for s in plan["source_routing"]["enabled"] if s != "openalex"]
                plan["source_routing"]["degraded"] = [{"source": "openalex", "reason": kind, "detail": str(exc)[:300]}]
                plan.setdefault("screening_notes", []).append(warning)
                sources_failed.append({"source": "openalex", "reason": kind})
                plan["sources_failed"] = list(sources_failed)
                plan["sources_succeeded"] = list(sources_succeeded)
                write_json(search_plan_path, plan)

        if args.arxiv:
            arxiv_path = temporary_dir / "arxiv.json"
            command_search_arxiv(
                argparse.Namespace(
                    query=plan["arxiv_query"],
                    limit=args.limit,
                    output=str(arxiv_path),
                )
            )
            source_files.append(str(arxiv_path))
            sources_succeeded.append("arxiv")

        if args.wos_export:
            wos_path = temporary_dir / "wos.json"
            command_import_wos_export(
                argparse.Namespace(
                    input=args.wos_export,
                    query=plan["wos_query"],
                    limit=args.limit,
                    output=str(wos_path),
                )
            )
            source_files.append(str(wos_path))
            sources_succeeded.append("web-of-science-official-export")

        plan["sources_attempted"] = list(sources_attempted)
        plan["sources_succeeded"] = list(sources_succeeded)
        plan["sources_failed"] = list(sources_failed)
        write_json(search_plan_path, plan)

        command_merge_rank(
            argparse.Namespace(
                inputs=source_files,
                query_plan=str(search_plan_path),
                keywords=None,
                top_n=args.top_n,
                output=str(ranked_path),
                csv=None,
                citation_weight="none",
                baseline=str(baseline_path) if baseline_path else None,
            )
        )
        ranked_data = load_json(ranked_path)
        for source in ranked_data.get("sources", []):
            source.pop("path", None)
            source["intermediate_retained"] = False
        # Re-apply incremental against the in-memory baseline so a default
        # "existing ranked_all.json" still works after it was copied aside.
        if baseline_records is not None:
            records, delta = search_quality.apply_incremental(ranked_data.get("records") or [], baseline_records)
            ranked_data["records"] = search_quality.sort_ranked(records)
            ranked_data["incremental"] = {**(delta or {}), "baseline": str(baseline_path)}
        write_json(ranked_path, ranked_data)

    if args.citation_provider:
        run_enrichment_on_changed(
            ranked_path,
            lambda: command_enrich_citations(
                argparse.Namespace(
                    ranked_json=str(ranked_path),
                    output=str(ranked_path),
                    provider=args.citation_provider,
                    s2_api_key=args.s2_api_key,
                    cache=args.citation_cache,
                    csv=None,
                )
            ),
        )

    if journal_metrics:
        run_enrichment_on_changed(
            ranked_path,
            lambda: command_enrich_journal_metrics(
                argparse.Namespace(
                    ranked_json=str(ranked_path),
                    journal_metrics=journal_metrics,
                    cas_zones=args.cas_zones,
                    jcr_zones=args.jcr_zones,
                    if_min=args.if_min,
                    if_max=args.if_max,
                    filter_to_matches=args.filter_journals,
                    output=str(ranked_path),
                    csv=None,
                )
            ),
        )

    if getattr(args, "easyscholar", False):
        run_enrichment_on_changed(
            ranked_path,
            lambda: command_enrich_easyscholar(
                argparse.Namespace(
                    ranked_json=str(ranked_path),
                    output=str(ranked_path),
                    easyscholar_api_key=args.easyscholar_api_key,
                    cache=args.easyscholar_cache,
                    min_interval=getattr(args, "easyscholar_min_interval", 1.0),
                    csv=None,
                )
            ),
        )

    final_data = load_json(ranked_path)
    records, identity_summary = apply_identity_verification(final_data.get("records") or [], args)
    final_data["records"] = records
    if identity_summary is not None:
        final_data["identity_verification"] = identity_summary
    write_json(ranked_path, final_data)
    write_incremental_artifacts(output_dir, final_data, final_data.get("incremental"))
    priority_sidecar = output_dir / "priority_recommendations.json"
    if getattr(args, "no_priority_recommendations", False):
        print("Priority recommendations skipped (--no-priority-recommendations); report Priority column defaults to 1.")
    elif priority_sidecar.exists():
        print(
            f"{priority_sidecar} already exists; kept as-is. "
            "Delete it or run recommend-priority to regenerate the draft."
        )
    else:
        explicit_scope = str(getattr(args, "scope", "") or "").strip()
        if explicit_scope:
            scope = project_scope_slug(explicit_scope)
            if not scope:
                raise ValueError("--scope must contain at least one letter or number")
        else:
            scope = project_scope_slug(output_dir.name) or "literature-run"
        payload = write_priority_recommendations(
            ranked_path,
            priority_sidecar,
            scope=scope,
            review_depth="abstract",
        )
        count_3 = sum(1 for value in payload["recommendations"].values() if value["priority"] == 3)
        count_2 = sum(1 for value in payload["recommendations"].values() if value["priority"] == 2)
        print(
            f"Draft priority_recommendations.json written to: {priority_sidecar} "
            f"(scope={scope}, priority 3: {count_3}, priority 2: {count_2}). "
            "It is a deterministic draft: edit it, then re-run render-report so the Priority column matches."
        )
    extra_csv: list[tuple[str, Any]] | None = [
        ("relevance_score", lambda r: str(r.get("relevance_score", "") or "")),
        ("incremental", lambda r: str(r.get("incremental") or "")),
        ("identity_status", lambda r: str((r.get("identity") or {}).get("status") or "")),
    ]
    if any(record.get("citation") for record in records):
        extra_csv.extend(
            [
                ("citation_count", lambda r: str((r.get("citation") or {}).get("citation_count", "") or "")),
                ("influential_citation_count", lambda r: str((r.get("citation") or {}).get("influential_citation_count", "") or "")),
                ("citation_provider", lambda r: (r.get("citation") or {}).get("provider", "")),
            ]
        )
    write_csv(csv_path, records, extra_fields=extra_csv)
    command_render_report(
        argparse.Namespace(
            ranked_json=str(ranked_path),
            question=args.question,
            top_n=args.top_n,
            output=str(report_path),
        )
    )
    final_plan = load_json(search_plan_path)
    attempted = final_plan.get("sources_attempted") or sources_attempted
    succeeded = final_plan.get("sources_succeeded") or sources_succeeded
    failed = final_plan.get("sources_failed") or sources_failed
    failed_text = ", ".join(
        f"{item.get('source')} ({item.get('reason')})" for item in failed
    ) or "none"
    print(
        f"Sources: attempted={','.join(attempted)}; "
        f"succeeded={','.join(succeeded) or 'none'}; "
        f"failed={failed_text}",
        file=sys.stderr,
    )
    print(f"Success! Review outputs written to: {output_dir}")


def escape_md(value: str) -> str:
    return str(value).replace("|", "\\|").replace("\n", " ")


SCRIPT = "literature-research/scripts/literature_search.py"


def planned_output_path(plan_output: str | Path, suffix: str) -> str:
    base = Path(plan_output)
    return str(base.parent / suffix)


def output_file_policy(allowed_outputs: list[str]) -> dict[str, Any]:
    return {
        "allowed_default_outputs": allowed_outputs,
        "forbidden_default_outputs": [
            "temporary helper scripts such as filter_q1_if.py, filter_*.py, *.R, or *.sh",
            "duplicate metrics files such as *_metrics.json or *_metrics.csv",
            "target-renamed result tables such as <target>_*_records.json or <target>_*_records.csv",
            "duplicate Markdown reports such as <target>.md or <target>_research_progress.md",
        ],
        "policy": (
            "Use scripts/literature_search.py commands and canonical output names for reusable workflows. "
            "Do not create ad hoc helper scripts, renamed duplicate JSON/CSV files, or duplicate Markdown reports unless the user explicitly requests a custom artifact."
        ),
    }


def command_step(
    step_id: str,
    description: str,
    argv: list[str],
    *,
    writes: list[str] | None = None,
    reads: list[str] | None = None,
    notes: list[str] | None = None,
) -> dict[str, Any]:
    return {
        "id": step_id,
        "owner": "script",
        "description": description,
        "argv": argv,
        "command": shlex.join(argv),
        "reads": reads or [],
        "writes": writes or [],
        "notes": notes or [],
    }


def agent_checkpoint(step_id: str, description: str, requires: list[str]) -> dict[str, Any]:
    return {
        "id": step_id,
        "owner": "agent_checkpoint",
        "description": description,
        "requires": requires,
    }


def journal_filter_args(args: argparse.Namespace) -> list[str]:
    parts: list[str] = []
    if getattr(args, "cas_zones", None):
        parts.extend(["--cas-zones", *args.cas_zones])
    if getattr(args, "jcr_zones", None):
        parts.extend(["--jcr-zones", *args.jcr_zones])
    if getattr(args, "if_min", None) is not None:
        parts.extend(["--if-min", str(args.if_min)])
    if getattr(args, "if_max", None) is not None:
        parts.extend(["--if-max", str(args.if_max)])
    return parts


def has_journal_quality_filter(args: argparse.Namespace) -> bool:
    return bool(
        getattr(args, "journal_metrics", None)
        or getattr(args, "cas_zones", None)
        or getattr(args, "jcr_zones", None)
        or getattr(args, "if_min", None) is not None
        or getattr(args, "if_max", None) is not None
    )


def _safe_filter_token(value: str) -> str:
    token = re.sub(r"[^a-z0-9]+", "_", value.lower()).strip("_")
    return token or "filter"


def _format_number_token(value: float) -> str:
    return ("%g" % value).replace(".", "p")


def journal_filtered_output_stem(args: argparse.Namespace) -> str:
    parts: list[str] = ["filtered"]
    if getattr(args, "jcr_zones", None):
        parts.extend(_safe_filter_token(zone) for zone in args.jcr_zones)
    if getattr(args, "if_min", None) is not None:
        parts.append(f"if_gt{_format_number_token(args.if_min)}")
    if getattr(args, "if_max", None) is not None:
        parts.append(f"if_lt{_format_number_token(args.if_max)}")
    if len(parts) == 1:
        parts.append("journal_quality")
    return "_".join(parts)


def append_merge_and_report_steps(
    steps: list[dict[str, Any]],
    *,
    inputs: list[str],
    query_plan: str,
    question: str,
    top_n: int,
    output: str,
    citation_weight: str = "none",
    easyscholar: bool = False,
    easyscholar_cache: str | None = None,
    easyscholar_min_interval: float = 1.0,
) -> None:
    ranked_json = planned_output_path(output, "ranked_all.json")
    ranked_csv = planned_output_path(output, "ranked_all.csv")
    report_md = planned_output_path(output, "report.md")
    merge_argv = [
        "uv",
        "run",
        SCRIPT,
        "merge-rank",
        "--inputs",
        *inputs,
        "--query-plan",
        query_plan,
        "--top-n",
        str(top_n),
        "--output",
        ranked_json,
        "--csv",
        ranked_csv,
    ]
    if citation_weight != "none":
        merge_argv.extend(["--citation-weight", citation_weight])
    steps.append(
        command_step(
            "merge_rank",
            "Merge, deduplicate, and rank saved source records.",
            merge_argv,
            reads=[*inputs, query_plan],
            writes=[ranked_json, ranked_csv],
        )
    )
    if easyscholar:
        enrich_easyscholar_argv = [
            "uv",
            "run",
            SCRIPT,
            "enrich-easyscholar",
            "--ranked-json",
            ranked_json,
            "--output",
            ranked_json,
        ]
        if easyscholar_cache:
            enrich_easyscholar_argv.extend(["--cache", easyscholar_cache])
        enrich_easyscholar_argv.extend(["--min-interval", str(easyscholar_min_interval)])
        steps.append(
            command_step(
                "enrich_easyscholar",
                "Enrich ranked records in place with easyscholar.cc journal rank data.",
                enrich_easyscholar_argv,
                reads=[ranked_json],
                writes=[ranked_json],
                notes=[
                    "Run after merge-rank so ranked records are available for enrichment.",
                    "Resolve the easyscholar API key at execution time from EASYSCHOLAR_SECRET_KEY or local config; plans never contain secrets.",
                    "Use the bundled JCR CSV's official journal name when resolved by ISSN, ISSN-L, or exact normalized title or abbreviation. Otherwise use the record's title with a trailing ' : ABBREVIATION' suffix stripped.",
                ],
            )
        )
    steps.append(
        agent_checkpoint(
            "inspect_ranked_evidence",
            "Inspect top records, score_reasons, source limitations, and whether the search needs another pass.",
            [ranked_json, ranked_csv],
        )
    )
    steps.append(
        command_step(
            "render_report",
            "Write the deterministic search record. Do not add synthesis prose.",
            [
                "uv",
                "run",
                SCRIPT,
                "render-report",
                "--ranked-json",
                ranked_json,
                "--question",
                question,
                "--top-n",
                str(top_n),
                "--output",
                report_md,
            ],
            reads=[ranked_json],
            writes=[report_md],
            notes=[
                "report.md is the search record. The script writes it; do not add synthesis prose.",
                "After priority_recommendations.json exists, re-run render-report so the Priority column matches.",
                "Do not create a second topical report unless the user explicitly asks for a summary.",
            ],
        )
    )
    steps.append(
        agent_checkpoint(
            "relevance_review",
            "Judge relevance to the search question. Start from the draft written by recommend-priority (or the review sidecar), keep only Priority 2 and 3 overrides, edit freely, then re-run render-report. Do not edit report.md by hand. Synthesis belongs in literature-writing, or in a separate summary only when the user asks.",
            [report_md, ranked_json],
        )
    )


def command_workflow_plan(args: argparse.Namespace) -> None:
    matches = [(key, route) for key, route in DATABASE_ROUTES.items() if route_matches(args.targets, route)]
    if not matches:
        raise ValueError(
            "no supported database matched --targets; available databases: "
            + ", ".join(route["display_name"] for route in DATABASE_ROUTES.values())
        )
    if has_journal_quality_filter(args) and not args.journal_metrics:
        raise ValueError("--journal-metrics is required when CAS/JCR/IF filters are requested")

    draft_plan = build_query_plan(args.question)
    query_plan = planned_output_path(args.output, "search_plan.json")
    steps: list[dict[str, Any]] = [
        agent_checkpoint(
            "clarify_scope",
            "Resolve high-impact ambiguity before retrieval: biological target, disease/process, species, years, article type, and exclusions.",
            [],
        ),
        command_step(
            "create_query_plan",
            "Create the auditable query-plan JSON scaffold.",
            ["uv", "run", SCRIPT, "plan", "--query", args.question, "--output", query_plan],
            writes=[query_plan],
        ),
        agent_checkpoint(
            "review_query_plan",
            "Review the generated terms and queries. Use expand-query if synonyms, MeSH terms, or CJK term splitting are needed.",
            [query_plan],
        ),
    ]

    source_outputs: list[str] = []
    if any(key == "pubmed" for key, _ in matches):
        if args.journal_metrics:
            subplan = planned_output_path(args.output, "pubmed_review_workflow.json")
            review_argv = [
                "uv",
                "run",
                SCRIPT,
                "pubmed-review-workflow",
                "--question",
                args.question,
                "--core-query",
                draft_plan["pubmed_query"],
                "--limit",
                str(args.limit),
                "--journal-metrics",
                args.journal_metrics,
                *journal_filter_args(args),
                "--top-n",
                str(args.top_n),
                "--output",
                subplan,
            ]
            if getattr(args, "easyscholar", False):
                review_argv.append("--easyscholar")
                if getattr(args, "easyscholar_cache", None):
                    review_argv.extend(["--easyscholar-cache", args.easyscholar_cache])
                review_argv.extend(
                    [
                        "--easyscholar-min-interval",
                        str(getattr(args, "easyscholar_min_interval", 1.0)),
                    ]
                )
            steps.append(
                command_step(
                    "pubmed_review_subplan",
                    "Generate the n8n-style PubMed review workflow plan with local journal-quality filtering.",
                    review_argv,
                    reads=[query_plan, args.journal_metrics],
                    writes=[subplan],
                )
            )
            steps.append(
                agent_checkpoint(
                    "run_pubmed_review_subplan",
                    "Execute the script steps listed in the PubMed review subplan, then continue with its final ranked JSON/report.",
                    [subplan],
                )
            )
        else:
            pubmed_json = planned_output_path(args.output, "pubmed_raw.json")
            source_outputs.append(pubmed_json)
            steps.append(
                command_step(
                    "search_pubmed",
                    "Retrieve PubMed metadata and abstracts through NCBI E-utilities.",
                    [
                        "uv",
                        "run",
                        SCRIPT,
                        "search-pubmed",
                        "--query",
                        draft_plan["pubmed_query"],
                        "--limit",
                        str(args.limit),
                        "--output",
                        pubmed_json,
                    ],
                    reads=[query_plan],
                    writes=[pubmed_json],
                )
            )

    if any(key == "openalex" for key, _ in matches):
        openalex_json = planned_output_path(args.output, "openalex_raw.json")
        source_outputs.append(openalex_json)
        openalex_argv = [
            "uv",
            "run",
            SCRIPT,
            "search-openalex",
            "--query",
            draft_plan["openalex_query"],
            "--limit",
            str(args.limit),
            "--output",
            openalex_json,
        ]
        year_filter = (draft_plan.get("openalex_filters") or {}).get("publication_year")
        if year_filter:
            openalex_argv.extend(["--publication-year", str(year_filter)])
        steps.append(
            command_step(
                "search_openalex",
                "Retrieve OpenAlex works. A free OPENALEX_API_KEY is required for review; the key is not written into the plan.",
                openalex_argv,
                reads=[query_plan],
                writes=[openalex_json],
            )
        )

    if any(key == "arxiv" for key, _ in matches):
        arxiv_json = planned_output_path(args.output, "arxiv_raw.json")
        source_outputs.append(arxiv_json)
        steps.append(
            command_step(
                "search_arxiv",
                "Retrieve arXiv preprint metadata through the public API.",
                [
                    "uv",
                    "run",
                    SCRIPT,
                    "search-arxiv",
                    "--query",
                    draft_plan["arxiv_query"],
                    "--limit",
                    str(args.limit),
                    "--output",
                    arxiv_json,
                ],
                reads=[query_plan],
                writes=[arxiv_json],
            )
        )

    if any(key == "web-of-science" for key, _ in matches):
        wos_json = planned_output_path(args.output, "wos_raw.json")
        source_outputs.append(wos_json)
        steps.append(
            agent_checkpoint(
                "wos_user_export",
                "Ask the user for an official Web of Science CSV/TSV export they downloaded. Do not browse Web of Science or use a campus browser.",
                [query_plan],
            )
        )
        steps.append(
            command_step(
                "import_wos_export",
                "Normalize the official Web of Science CSV/TSV export.",
                [
                    "uv",
                    "run",
                    SCRIPT,
                    "import-wos-export",
                    "--input",
                    "WOS_EXPORT.tsv",
                    "--query",
                    draft_plan["wos_query"],
                    "--limit",
                    str(args.limit),
                    "--output",
                    wos_json,
                ],
                reads=["WOS_EXPORT.tsv"],
                writes=[wos_json],
                notes=["Replace WOS_EXPORT.tsv with the official export path the user supplied. Keep that file outside the repository."],
            )
        )

    if source_outputs:
        append_merge_and_report_steps(
            steps,
            inputs=source_outputs,
            query_plan=query_plan,
            question=args.question,
            top_n=args.top_n,
            output=args.output,
            citation_weight=args.citation_weight,
            easyscholar=getattr(args, "easyscholar", False),
            easyscholar_cache=getattr(args, "easyscholar_cache", None),
            easyscholar_min_interval=getattr(args, "easyscholar_min_interval", 1.0),
        )

    output = {
        "created_at": current_date(),
        "workflow": "script-led academic literature workflow",
        "question": args.question,
        "targets": args.targets,
        "limit": args.limit,
        "top_n": args.top_n,
        "draft_queries": {
            "pubmed_query": draft_plan["pubmed_query"],
            "openalex_query": draft_plan["openalex_query"],
            "arxiv_query": draft_plan["arxiv_query"],
            "wos_query": draft_plan["wos_query"],
        },
        "steps": steps,
        "file_policy": output_file_policy([args.output, *[path for step in steps if step.get("owner") == "script" for path in step.get("writes", [])]]),
        "subagent_policy": (
            "Use subagents only for independent source/topic evidence packages. "
            "Do not create subagents for XML parsing, ISSN filtering, ranking, file writes, or citation formatting. "
            "The canonical Markdown deliverable is report.md, the script-written search record. Do not revise it into a review."
        ),
    }
    write_json(args.output, output)
    print(f"Success! Workflow plan written to: {args.output}")


def command_pubmed_review_workflow(args: argparse.Namespace) -> None:
    if has_journal_quality_filter(args) and not args.journal_metrics:
        raise ValueError("--journal-metrics is required when CAS/JCR/IF filters are requested")
    query_plan = planned_output_path(args.output, "search_plan.json")
    core_json = planned_output_path(args.output, "pubmed_raw.json")
    final_pubmed_json = core_json
    steps: list[dict[str, Any]] = [
        command_step(
            "create_query_plan",
            "Create a query-plan scaffold for audit. The provided core query remains the executable PubMed query.",
            ["uv", "run", SCRIPT, "plan", "--query", args.question, "--output", query_plan],
            writes=[query_plan],
        ),
        agent_checkpoint(
            "review_core_query",
            "Confirm the executable core PubMed query matches the user's biological question before retrieval.",
            [query_plan],
        ),
        command_step(
            "pubmed_core_search",
            "Run the broad first-pass PubMed search and save abstracts plus ISSNs.",
            [
                "uv",
                "run",
                SCRIPT,
                "search-pubmed",
                "--query",
                args.core_query,
                "--limit",
                str(args.limit),
                "--output",
                core_json,
            ],
            writes=[core_json],
        ),
    ]

    ranked_json = planned_output_path(args.output, "ranked_all.json")
    ranked_csv = planned_output_path(args.output, "ranked_all.csv")
    merge_argv = [
        "uv",
        "run",
        SCRIPT,
        "merge-rank",
        "--inputs",
        final_pubmed_json,
        "--query-plan",
        query_plan,
        "--top-n",
        str(args.top_n),
        "--output",
        ranked_json,
        "--csv",
        ranked_csv,
    ]
    if args.citation_weight != "none":
        merge_argv.extend(["--citation-weight", args.citation_weight])
    steps.append(
        command_step(
            "merge_rank",
            "Merge, deduplicate, and rank the broad PubMed result set before journal-quality filtering.",
            merge_argv,
            reads=[final_pubmed_json, query_plan],
            writes=[ranked_json, ranked_csv],
        )
    )
    if getattr(args, "easyscholar", False):
        enrich_easyscholar_argv = [
            "uv",
            "run",
            SCRIPT,
            "enrich-easyscholar",
            "--ranked-json",
            ranked_json,
            "--output",
            ranked_json,
        ]
        if getattr(args, "easyscholar_cache", None):
            enrich_easyscholar_argv.extend(["--cache", args.easyscholar_cache])
        enrich_easyscholar_argv.extend(
            ["--min-interval", str(getattr(args, "easyscholar_min_interval", 1.0))]
        )
        steps.append(
            command_step(
                "enrich_easyscholar",
                "Enrich ranked records in place with easyscholar.cc journal rank data.",
                enrich_easyscholar_argv,
                reads=[ranked_json],
                writes=[ranked_json],
                notes=[
                    "Resolve the easyscholar API key at execution time from EASYSCHOLAR_SECRET_KEY or local config; plans never contain secrets.",
                    "Use the bundled JCR CSV's official journal name when resolved by ISSN, ISSN-L, or exact normalized title or abbreviation. Otherwise use the record's title with a trailing ' : ABBREVIATION' suffix stripped.",
                ],
            )
        )
    render_input_json = ranked_json
    if args.journal_metrics:
        filtered_stem = journal_filtered_output_stem(args)
        enriched_json = planned_output_path(args.output, f"{filtered_stem}.json")
        enriched_csv = planned_output_path(args.output, f"{filtered_stem}.csv")
        enrich_argv = [
            "uv",
            "run",
            SCRIPT,
            "enrich-journal-metrics",
            "--ranked-json",
            ranked_json,
            "--journal-metrics",
            args.journal_metrics,
            *journal_filter_args(args),
            "--filter-to-matches",
            "--output",
            enriched_json,
            "--csv",
            enriched_csv,
        ]
        steps.append(
            command_step(
                "local_journal_quality_filter",
                "Match ranked records locally by ISSN, ISSN-L, or exact normalized title or abbreviation, then apply CAS/JCR/IF filters.",
                enrich_argv,
                reads=[ranked_json, args.journal_metrics],
                writes=[enriched_json, enriched_csv],
                notes=[
                    "This is the default path for Q/IF filtering because it avoids extra audit files and NCBI 413 errors from long ISSN queries.",
                    "The output preserves matched journal metrics for audit.",
                    "Use journal-filter-query only as an explicit troubleshooting or PubMed second-pass fallback.",
                ],
            )
        )
        render_input_json = enriched_json
    steps.append(
        agent_checkpoint(
            "inspect_ranked_evidence",
            "Inspect top records, score_reasons, journal_metrics_filter, source limitations, and whether the search needs another pass.",
            [render_input_json],
        )
    )
    report_md = planned_output_path(args.output, "report.md")
    steps.append(
        command_step(
            "render_report",
            "Write the deterministic search record. Do not add synthesis prose.",
            [
                "uv",
                "run",
                SCRIPT,
                "render-report",
                "--ranked-json",
                render_input_json,
                "--question",
                args.question,
                "--top-n",
                str(args.top_n),
                "--output",
                report_md,
            ],
            reads=[render_input_json],
            writes=[report_md],
            notes=[
                "report.md is the search record. The script writes it; do not add synthesis prose.",
                "After priority_recommendations.json exists, re-run render-report so the Priority column matches.",
                "Do not create a second topical report unless the user explicitly asks for a summary.",
            ],
        )
    )
    steps.append(
        agent_checkpoint(
            "relevance_review",
            "Judge relevance to the search question. Start from the draft written by recommend-priority (or the review sidecar), keep only Priority 2 and 3 overrides, edit freely, then re-run render-report. Do not edit report.md by hand. Synthesis belongs in literature-writing, or in a separate summary only when the user asks.",
            [report_md, render_input_json],
        )
    )
    output = {
        "created_at": current_date(),
        "workflow": "n8n-style PubMed review workflow",
        "question": args.question,
        "core_query": args.core_query,
        "limit": args.limit,
        "top_n": args.top_n,
        "journal_quality_filter_enabled": bool(args.journal_metrics),
        "steps": steps,
        "file_policy": output_file_policy([args.output, *[path for step in steps if step.get("owner") == "script" for path in step.get("writes", [])]]),
        "agent_policy": (
            "Agent reviews query semantics, journal-filter intent, and relevance to the search question. "
            "Scripts own retrieval, parsing, local ISSN/journal metric filtering, ranking, and the search record. "
            "Use PubMed ISSN second-pass filtering only as an explicit fallback when result volume requires it and the ISSN query is short enough. "
            "The canonical Markdown deliverable is report.md, the script-written search record. Do not revise it into a review. "
            "Do not create ad hoc helper scripts or renamed duplicate JSON/CSV outputs."
        ),
    }
    write_json(args.output, output)
    print(f"Success! PubMed review workflow written to: {args.output}")


def normalize_route_text(value: str) -> str:
    return re.sub(r"[^a-z0-9]+", " ", value.lower()).strip()


def all_routes_requested(target: str) -> bool:
    return normalize_route_text(target) in {"all", "all databases", "all sources", "all supported databases"}


def route_matches(target: str, route: dict[str, Any]) -> bool:
    if all_routes_requested(target):
        return True
    normalized_target = normalize_route_text(target)
    candidates = [route.get("display_name", ""), *route.get("aliases", [])]
    for candidate in candidates:
        normalized_candidate = normalize_route_text(str(candidate))
        if normalized_candidate and normalized_candidate in normalized_target:
            return True
    return False


def command_database_route(args: argparse.Namespace) -> None:
    matches = []
    for key, route in DATABASE_ROUTES.items():
        if route_matches(args.target, route):
            item = dict(route)
            item["key"] = key
            matches.append(item)
    output = {
        "created_at": current_date(),
        "target": args.target,
        "matched_count": len(matches),
        "matches": matches,
        "available_databases": [route["display_name"] for route in DATABASE_ROUTES.values()],
        "default_policy": (
            "Use the PubMed and OpenAlex APIs for default retrieval. "
            "Web of Science is a CSV/TSV export the user downloaded. "
            "Do not browse campus or subscription databases."
        ),
    }
    write_json(args.output, output)
    print(f"Success! Database route written to: {args.output}")


def subagent_prompt(question: str, route_key: str, route: dict[str, Any], query_plan: str | None) -> str:
    plan_text = f"Use this query-plan file as the source of truth: {query_plan}." if query_plan else "Create or review an auditable query plan before retrieval."
    web_access_text = (
        "Do not browse this database. "
        + (
            "Ask the user for the official export file they downloaded."
            if route.get("access_mode") == "user-supplied-official-export"
            else "Use the API or import command in the database pattern."
        )
    )
    expected = "; ".join(route.get("expected_evidence", []))
    return (
        "You must load the literature-research skill and follow its No Evidence, No Conclusion rule.\n"
        f"Research question: {question}\n"
        f"Assigned database/source: {route.get('display_name')} ({route.get('access_mode')}).\n"
        f"{plan_text}\n"
        f"{web_access_text}\n"
        f"Use the database pattern reference: {route.get('pattern_reference')}.\n"
        f"Primary tool/path: {route.get('primary_tool')}.\n"
        f"Expected evidence files: {expected}.\n"
        "Return only a concise source-level handoff: exact query used, filters/limits, "
        "record count, output file paths, top 5 candidate records with IDs/DOIs/URLs, "
        "and limitations. Do not write the final scientific conclusion."
    )


def command_subagent_plan(args: argparse.Namespace) -> None:
    matches = []
    for key, route in DATABASE_ROUTES.items():
        if route_matches(args.targets, route):
            item = dict(route)
            item["key"] = key
            item["task_id"] = f"database-{key}"
            item["prompt"] = subagent_prompt(args.question, key, route, args.query_plan)
            item["handoff_required_fields"] = [
                "database",
                "exact_query",
                "filters_and_limits",
                "record_count",
                "output_files",
                "top_records",
                "limitations",
            ]
            matches.append(item)
    if not matches:
        raise ValueError(
            "no supported database matched --targets; available databases: "
            + ", ".join(route["display_name"] for route in DATABASE_ROUTES.values())
        )
    output = {
        "created_at": current_date(),
        "question": args.question,
        "targets": args.targets,
        "query_plan": args.query_plan,
        "subagent_count": len(matches),
        "subagents": matches,
        "main_agent_aggregation": [
            "Wait for every subagent handoff or record an explicit source failure.",
            "Verify each handoff includes saved evidence file paths before using its claims.",
            "Run merge-rank on all produced source JSON files with the shared query plan or keywords.",
            "Inspect score_reasons and source limitations before judging relevance.",
            "Run render-report to write the search record. Do not add synthesis to report.md.",
        ],
        "parallel_policy": (
            "Split only independent database/source tasks. Shared API rate limits remain enforced "
            "by the helper script. Do not browse campus or subscription databases."
        ),
    }
    write_json(args.output, output)
    print(f"Success! Subagent plan written to: {args.output}")

def positive_int(value: str) -> int:
    parsed = int(value)
    if parsed <= 0:
        raise argparse.ArgumentTypeError("value must be a positive integer")
    return parsed


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description="Academic literature search helper")
    sub = parser.add_subparsers(dest="command", required=True)

    config = sub.add_parser("config", help="initialize or inspect local configuration")
    config.add_argument("--init", action="store_true", help="create local config template")
    config.add_argument("--show", action="store_true", help="show config path and key status")
    config.add_argument("--set-pubmed-api-key", help=argparse.SUPPRESS)
    config.add_argument("--set-s2-api-key", help=argparse.SUPPRESS)
    config.add_argument("--set-easyscholar-key", help=argparse.SUPPRESS)
    config.add_argument("--set-openalex-api-key", help=argparse.SUPPRESS)
    config.set_defaults(func=command_config)

    review = sub.add_parser(
        "review",
        help="run the common PubMed-first retrieval, rank, CSV, and report workflow",
    )
    review.add_argument("--question", required=True)
    review.add_argument("--pubmed-query", help="explicit reviewed PubMed query; otherwise derive a keyword query from --question")
    review.add_argument("--decomposition-json", help="agent-authored problem decomposition JSON; requires --pubmed-query")
    review.add_argument("--limit", required=True, type=positive_int)
    review.add_argument("--top-n", required=True, type=positive_int)
    review.add_argument("--output", required=True, help="output directory for the four canonical artifacts")
    review.add_argument(
        "--baseline",
        help="previous ranked_all.json for incremental comparison; defaults to the output directory's existing ranked_all.json when present",
    )
    review.add_argument(
        "--no-verify",
        action="store_true",
        help="skip live DOI/PMID verification against PubMed, NCBI ID Converter, and Crossref",
    )
    review.add_argument(
        "--verify-cache",
        help="optional JSON cache for identity lookups, reused across repeated reviews",
    )
    review.add_argument("--api-key", help=argparse.SUPPRESS)
    review.add_argument("--arxiv", action="store_true", help="also retrieve arXiv records")
    review.add_argument(
        "--no-openalex",
        action="store_true",
        help="skip OpenAlex even if OPENALEX_API_KEY is configured (PubMed only)",
    )
    review.add_argument("--openalex-api-key", help=argparse.SUPPRESS)
    review.add_argument(
        "--openalex-query",
        help="exact OpenAlex search string; default is the PubMed query with field tags removed",
    )
    review.add_argument(
        "--wos-export",
        help="also import an official Web of Science CSV/TSV export the user downloaded",
    )
    review.add_argument(
        "--citation-provider",
        choices=["auto", "semantic-scholar", "crossref"],
        metavar="{auto,crossref}",
        help="conditionally enrich citation counts; omitted by default",
    )
    review.add_argument("--s2-api-key", help=argparse.SUPPRESS)
    review.add_argument("--citation-cache", help="optional reusable citation cache JSON")
    review.add_argument(
        "--journal-metrics",
        help="override the default bundled 2025 JCR/IF metrics CSV",
    )
    review.add_argument(
        "--no-journal-metrics",
        action="store_true",
        help="skip the default journal-metrics lookup for this run",
    )
    review.add_argument("--cas-zones", nargs="+")
    review.add_argument("--jcr-zones", nargs="+")
    review.add_argument("--if-min", type=float)
    review.add_argument("--if-max", type=float)
    review.add_argument(
        "--filter-journals",
        action="store_true",
        help="keep only journal-metric matches; requires --journal-metrics",
    )
    review.add_argument(
        "--easyscholar",
        action="store_true",
        help="enrich records with easyscholar.cc journal rank data",
    )
    review.add_argument("--easyscholar-api-key", help=argparse.SUPPRESS)
    review.add_argument("--easyscholar-cache", help="path to easyscholar cache JSON")
    review.add_argument(
        "--easyscholar-min-interval",
        type=float,
        default=1.0,
        help="seconds between easyscholar API calls",
    )
    review.add_argument(
        "--no-priority-recommendations",
        action="store_true",
        help="do not write the draft priority_recommendations.json sidecar during review",
    )
    review.add_argument(
        "--scope",
        "--project-slug",
        dest="scope",
        help=(
            "project slug written into priority_recommendations.json; use the same slug as "
            "zotero_sync_literature_project. Defaults to the slugified output directory name, "
            "which then imports at Priority 1 if the project slug is different."
        ),
    )
    review.set_defaults(func=command_review)

    workflow = sub.add_parser("workflow-plan", help="generate a script-led academic research workflow plan")
    workflow.add_argument("--question", required=True)
    workflow.add_argument("--targets", required=True)
    workflow.add_argument("--limit", required=True, type=positive_int)
    workflow.add_argument("--top-n", type=positive_int, default=30)
    workflow.add_argument("--journal-metrics")
    workflow.add_argument("--cas-zones", nargs="+")
    workflow.add_argument("--jcr-zones", nargs="+")
    workflow.add_argument("--if-min", type=float)
    workflow.add_argument("--if-max", type=float)
    workflow.add_argument(
        "--citation-weight",
        choices=["none", "log", "bucket"],
        default="none",
        help="citation scoring mode to pass through to merge-rank",
    )
    workflow.add_argument("--easyscholar", action="store_true", help="include easyscholar enrichment step")
    workflow.add_argument("--easyscholar-api-key", help=argparse.SUPPRESS)
    workflow.add_argument("--easyscholar-cache", help="path to easyscholar cache JSON")
    workflow.add_argument(
        "--easyscholar-min-interval",
        type=float,
        default=1.0,
        help="seconds between easyscholar API calls",
    )
    workflow.add_argument("--output", required=True)
    workflow.set_defaults(func=command_workflow_plan)

    pubmed_review = sub.add_parser(
        "pubmed-review-workflow",
        help="generate an n8n-style PubMed review workflow plan",
    )
    pubmed_review.add_argument("--question", required=True)
    pubmed_review.add_argument("--core-query", required=True)
    pubmed_review.add_argument("--limit", required=True, type=positive_int)
    pubmed_review.add_argument("--top-n", type=positive_int, default=30)
    pubmed_review.add_argument("--journal-metrics")
    pubmed_review.add_argument("--cas-zones", nargs="+")
    pubmed_review.add_argument("--jcr-zones", nargs="+")
    pubmed_review.add_argument("--if-min", type=float)
    pubmed_review.add_argument("--if-max", type=float)
    pubmed_review.add_argument(
        "--citation-weight",
        choices=["none", "log", "bucket"],
        default="none",
        help="citation scoring mode to pass through to merge-rank",
    )
    pubmed_review.add_argument("--easyscholar", action="store_true", help="include easyscholar enrichment step")
    pubmed_review.add_argument("--easyscholar-api-key", help=argparse.SUPPRESS)
    pubmed_review.add_argument("--easyscholar-cache", help="path to easyscholar cache JSON")
    pubmed_review.add_argument(
        "--easyscholar-min-interval",
        type=float,
        default=1.0,
        help="seconds between easyscholar API calls",
    )
    pubmed_review.add_argument("--output", required=True)
    pubmed_review.set_defaults(func=command_pubmed_review_workflow)

    plan = sub.add_parser("plan", help="create a query-plan template")
    plan.add_argument("--query", required=True)
    plan.add_argument("--output", required=True)
    plan.set_defaults(func=command_plan)

    database_route = sub.add_parser(
        "database-route",
        help="recommend an access mode for an academic database target",
    )
    database_route.add_argument("--target", required=True)
    database_route.add_argument("--output", required=True)
    database_route.set_defaults(func=command_database_route)

    subagent_plan = sub.add_parser(
        "subagent-plan",
        help="generate parallel database-search subagent prompts",
    )
    subagent_plan.add_argument("--question", required=True)
    subagent_plan.add_argument("--targets", required=True)
    subagent_plan.add_argument("--output", required=True)
    subagent_plan.add_argument("--query-plan")
    subagent_plan.set_defaults(func=command_subagent_plan)
    pubmed = sub.add_parser("search-pubmed", help="search PubMed through NCBI E-utilities")
    pubmed.add_argument("--query")
    pubmed.add_argument("--query-json", help="JSON file containing a PubMed query string")
    pubmed.add_argument("--query-field", default="pubmed_query", help="field to read from --query-json")
    pubmed.add_argument("--limit", required=True, type=positive_int)
    pubmed.add_argument("--output", required=True)
    pubmed.add_argument("--api-key", help=argparse.SUPPRESS)
    pubmed.set_defaults(func=command_search_pubmed)

    lookup = sub.add_parser(
        "lookup-title",
        help="look up a known title on PubMed; output uses the same schema as search-pubmed and can be merged",
    )
    lookup.add_argument("--title", required=True, help="paper title, searched as a PubMed Title query")
    lookup.add_argument("--limit", type=positive_int, default=5, help="maximum records (default: 5)")
    lookup.add_argument("--output", required=True)
    lookup.add_argument("--api-key", help=argparse.SUPPRESS)
    lookup.set_defaults(func=command_lookup_title)

    fetch_ids = sub.add_parser(
        "fetch-ids",
        help="fetch PubMed records by PMID and/or DOI; output uses the same records schema as search-pubmed",
    )
    fetch_ids.add_argument("--pmid", action="append", help="PMID, comma-separated or repeated")
    fetch_ids.add_argument("--doi", action="append", help="DOI, comma-separated or repeated")
    fetch_ids.add_argument("--output", required=True)
    fetch_ids.add_argument("--api-key", help=argparse.SUPPRESS)
    fetch_ids.set_defaults(func=command_fetch_ids)

    show = sub.add_parser(
        "show",
        help="print a compact table of records from a ranked or source JSON file",
    )
    show.add_argument("--input", required=True, help="ranked_all.json or a source records JSON")
    show.add_argument("--top", type=positive_int, default=20, help="rows to print (default: 20)")
    show.add_argument(
        "--fields",
        default="evidence_id,pmid,year,journal,title",
        help="comma-separated fields (default: evidence_id,pmid,year,journal,title)",
    )
    show.add_argument("--output", help="optional file for the table; also printed to stdout")
    show.set_defaults(func=command_show_records)

    openalex = sub.add_parser("search-openalex", help="search OpenAlex works; set OPENALEX_API_KEY for the authenticated pool")
    openalex.add_argument("--query", required=True, help="exact OpenAlex search string")
    openalex.add_argument("--limit", required=True, type=positive_int)
    openalex.add_argument("--publication-year", help="OpenAlex publication_year filter, such as 2022-2026")
    openalex.add_argument("--output", required=True)
    openalex.add_argument("--openalex-api-key", help=argparse.SUPPRESS)
    openalex.set_defaults(func=command_search_openalex)

    arxiv = sub.add_parser("search-arxiv", help="search arXiv public API")
    arxiv.add_argument("--query", required=True)
    arxiv.add_argument("--limit", required=True, type=positive_int)
    arxiv.add_argument("--output", required=True)
    arxiv.set_defaults(func=command_search_arxiv)


    wos_import = sub.add_parser(
        "import-wos-export",
        help="normalize an official Web of Science CSV/TSV export the user downloaded",
    )
    wos_import.add_argument("--input", required=True, nargs="+", help="one or more official WoS CSV/TSV export batches")
    wos_import.add_argument("--query")
    wos_import.add_argument("--limit", required=True, type=positive_int)
    wos_import.add_argument("--output", required=True)
    wos_import.set_defaults(func=command_import_wos_export)

    merge = sub.add_parser("merge-rank", help="deduplicate and transparently rank records")
    merge.add_argument("--inputs", required=True, nargs="+")
    merge.add_argument("--query-plan")
    merge.add_argument("--keywords")
    merge.add_argument("--top-n", required=True, type=positive_int)
    merge.add_argument("--output", required=True)
    merge.add_argument("--csv")
    merge.add_argument(
        "--baseline",
        help="previous ranked_all.json; annotate records as added/updated/unchanged and write an incremental summary",
    )
    merge.add_argument(
        "--citation-weight",
        choices=["none", "log", "bucket"],
        default="none",
        help="citation scoring mode: none (default), log (log-scaled, cap 5), bucket (threshold-based)",
    )
    merge.set_defaults(func=command_merge_rank)

    journal_filter = sub.add_parser(
        "journal-filter-query",
        help="generate a PubMed ISSN query from a journal metrics CSV",
    )
    journal_filter.add_argument("--journal-metrics", required=True)
    journal_filter.add_argument("--cas-zones", nargs="+")
    journal_filter.add_argument("--jcr-zones", nargs="+")
    journal_filter.add_argument("--if-min", type=float)
    journal_filter.add_argument("--if-max", type=float)
    journal_filter.add_argument("--mesh-terms", nargs="+", help="MeSH terms to add as filter clause")
    journal_filter.add_argument("--output", required=True)
    journal_filter.add_argument("--markdown")
    journal_filter.set_defaults(func=command_journal_filter_query)

    compose_pubmed = sub.add_parser(
        "compose-pubmed-query",
        help="combine a core PubMed query with an ISSN/MeSH filter JSON",
    )
    compose_pubmed.add_argument("--core-query", required=True)
    compose_pubmed.add_argument("--filter-json", required=True)
    compose_pubmed.add_argument(
        "--filter-field",
        default="pubmed_combined_query",
        help="filter JSON field to use; falls back to pubmed_issn_query when empty",
    )
    compose_pubmed.add_argument("--output", required=True)
    compose_pubmed.add_argument("--markdown")
    compose_pubmed.set_defaults(func=command_compose_pubmed_query)

    enrich = sub.add_parser(
        "enrich-journal-metrics",
        help="add journal IF/CAS/JCR metadata by ISSN or exact normalized title or abbreviation",
    )
    enrich.add_argument("--ranked-json", required=True)
    enrich.add_argument("--journal-metrics", required=True)
    enrich.add_argument("--cas-zones", nargs="+")
    enrich.add_argument("--jcr-zones", nargs="+")
    enrich.add_argument("--if-min", type=float)
    enrich.add_argument("--if-max", type=float)
    enrich.add_argument(
        "--filter-to-matches",
        action="store_true",
        help="keep only records whose matched journal satisfies the selected metric filters",
    )
    enrich.add_argument("--output", required=True)
    enrich.add_argument("--csv")
    enrich.set_defaults(func=command_enrich_journal_metrics)

    enrich_easyscholar = sub.add_parser(
        "enrich-easyscholar",
        help="enrich ranked records with easyscholar.cc journal rank data by journal name",
    )
    enrich_easyscholar.add_argument("--ranked-json", required=True)
    enrich_easyscholar.add_argument("--output", required=True)
    enrich_easyscholar.add_argument(
        "--selection-json",
        help="optional schema 1.0 evidence_ids selection; only selected journal records are queried",
    )
    enrich_easyscholar.add_argument(
        "--easyscholar-api-key",
        help=argparse.SUPPRESS,
    )
    enrich_easyscholar.add_argument(
        "--cache",
        help="path to easyscholar cache JSON (default: the ai4s-literature-workbench cache directory)",
    )
    enrich_easyscholar.add_argument(
        "--journal-metrics",
        help="journal metrics CSV for official-name lookup by ISSN or exact normalized name (default: bundled JCR CSV)",
    )
    enrich_easyscholar.add_argument(
        "--min-interval",
        type=float,
        default=1.0,
        help="seconds between easyscholar API calls (default: 1.0)",
    )
    enrich_easyscholar.add_argument(
        "--max-seconds",
        type=float,
        help="stop starting new EasyScholar API calls after this many seconds and write a partial result; cache hits are kept",
    )
    enrich_easyscholar.add_argument("--csv")
    enrich_easyscholar.set_defaults(func=command_enrich_easyscholar)

    enrich_cite = sub.add_parser(
        "enrich-citations",
        help="enrich ranked records with point-in-time citation counts",
    )
    enrich_cite.add_argument("--ranked-json", required=True)
    enrich_cite.add_argument("--output", required=True)
    enrich_cite.add_argument(
        "--provider",
        choices=["auto", "semantic-scholar", "crossref"],
        metavar="{auto,crossref}",
        default="auto",
    )
    enrich_cite.add_argument("--s2-api-key", help=argparse.SUPPRESS)
    enrich_cite.add_argument("--cache", help="path to citation cache JSON for reuse across runs")
    enrich_cite.add_argument("--csv")
    enrich_cite.set_defaults(func=command_enrich_citations)

    extract_conc = sub.add_parser(
        "extract-conclusions",
        help="extract core conclusions from paper abstracts (scaffold/apply two-step)",
    )
    extract_conc.add_argument("--ranked-json", required=True)
    extract_conc.add_argument("--top-n", type=positive_int, default=20)
    extract_conc.add_argument("--mode", required=True, choices=["scaffold", "apply"])
    extract_conc.add_argument("--scaffold", help="filled scaffold JSON (required for apply mode)")
    extract_conc.add_argument("--output", required=True)
    extract_conc.add_argument("--csv")
    extract_conc.set_defaults(func=command_extract_conclusions)

    expand_q = sub.add_parser(
        "expand-query",
        help="expand query plan terms with LLM-assisted synonyms and MeSH vocabulary (scaffold/apply)",
    )
    expand_q.add_argument("--query-plan", required=True)
    expand_q.add_argument("--mode", required=True, choices=["scaffold", "apply"])
    expand_q.add_argument("--scaffold", help="filled scaffold JSON (required for apply mode)")
    expand_q.add_argument("--output", required=True)
    expand_q.set_defaults(func=command_expand_query)

    report = sub.add_parser("render-report", help="write the deterministic search record")
    report.add_argument("--ranked-json", required=True)
    report.add_argument("--question", required=True)
    report.add_argument("--top-n", required=True, type=positive_int)
    report.add_argument("--output", required=True)
    report.add_argument(
        "--priority-recommendations",
        help="optional priority_recommendations.json; otherwise a sibling file is used when present",
    )
    report.set_defaults(func=command_render_report)

    recommend = sub.add_parser(
        "recommend-priority",
        help="write a draft priority_recommendations.json from a ranked_all.json file",
    )
    recommend.add_argument("--ranked-json", required=True)
    recommend.add_argument(
        "--scope",
        help="project slug; defaults to the slugified parent directory name of the ranked file",
    )
    recommend.add_argument(
        "--review-depth",
        default="abstract",
        choices=list(PRIORITY_REVIEW_DEPTHS),
        help="review depth recorded in the sidecar (default: abstract)",
    )
    recommend.add_argument(
        "--max-priority-3",
        type=positive_int,
        default=PRIORITY_3_CAP,
        help=f"cap on Priority 3 recommendations (default: {PRIORITY_3_CAP})",
    )
    recommend.add_argument(
        "--max-priority-2",
        type=positive_int,
        default=PRIORITY_2_CAP,
        help=f"cap on Priority 2 recommendations (default: {PRIORITY_2_CAP})",
    )
    recommend.add_argument(
        "--output",
        help="output path (default: priority_recommendations.json next to the ranked file)",
    )
    recommend.set_defaults(func=command_recommend_priority)

    verify = sub.add_parser(
        "verify-identities",
        help="check DOI/PMID of ranked records against PubMed, NCBI ID Converter, and Crossref",
    )
    verify.add_argument("--ranked-json", required=True)
    verify.add_argument("--output", help="defaults to overwriting --ranked-json")
    verify.add_argument("--verify-cache", help="optional JSON cache for identity lookups")
    verify.add_argument("--api-key", help=argparse.SUPPRESS)
    verify.add_argument(
        "--no-verify",
        action="store_true",
        help=argparse.SUPPRESS,  # accepted so apply_identity_verification can be tested as a skip
    )
    verify.set_defaults(func=command_verify_identities)
    return parser


def main(argv: list[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    try:
        args.func(args)
        return 0
    except RateLimitError as exc:
        print(f"Rate limit error: {exc}", file=sys.stderr)
        return 1
    except Exception as exc:  # noqa: BLE001 - CLI should surface actionable errors.
        print(f"Error: {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
