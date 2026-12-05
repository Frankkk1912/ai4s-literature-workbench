"""Shared normalization for exact journal title and abbreviation matching."""

from typing import Any


def journal_name_key(value: Any) -> str:
    text = str(value or "").casefold().replace("&", "and")
    return "".join(char for char in text if char.isalnum())
