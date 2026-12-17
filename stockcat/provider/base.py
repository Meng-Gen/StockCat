from __future__ import annotations

import calendar
import datetime
import re
from typing import Any


class ProviderError(Exception):
    """Base exception for data provider failures."""


class RateLimitError(ProviderError):
    """Raised when an upstream API rate limit or quota is exceeded."""


class ApiResponseError(ProviderError):
    """Raised when an upstream API returns an unexpected status or payload."""


_NULL_TOKENS = frozenset({"", "-", "－", "—", "N/A", "NA", "null", "None", "不適用"})
_PAREN_NUMBER_RE = re.compile(r"^\(\s*([0-9.,]+)\s*\)$")
_ROC_YMD_COMPACT_RE = re.compile(r"^(\d{2,3})(\d{2})(\d{2})$")
_ROC_YM_COMPACT_RE = re.compile(r"^(\d{2,3})(\d{2})$")
_ROC_YMD_SEP_RE = re.compile(r"^(\d{2,3})[/-](\d{1,2})[/-](\d{1,2})$")
_ROC_YM_SEP_RE = re.compile(r"^(\d{2,3})[/-](\d{1,2})$")
_ISO_YMD_COMPACT_RE = re.compile(r"^(\d{4})(\d{2})(\d{2})$")


def clean_record_keys(record: dict[str, Any]) -> dict[str, Any]:
    """Strip leading/trailing whitespace from JSON keys (common in TWSE/TPEx payloads)."""
    return {
        (k.strip() if isinstance(k, str) else k): v
        for k, v in record.items()
    }


def parse_number(value: Any) -> float | None:
    """Parse numeric values from API strings, ints, floats, or placeholders."""
    if value is None or isinstance(value, bool):
        return None
    if isinstance(value, (int, float)):
        return float(value)

    text = str(value).strip().replace("\u3000", "")
    if text in _NULL_TOKENS:
        return None

    cleaned = text.replace(",", "")
    if cleaned.endswith("%"):
        try:
            return float(cleaned[:-1].strip()) * 0.01
        except ValueError:
            return None

    paren_match = _PAREN_NUMBER_RE.match(cleaned)
    if paren_match:
        try:
            return -float(paren_match.group(1))
        except ValueError:
            return None

    try:
        return float(cleaned)
    except ValueError:
        return None


def parse_iso_date(value: str | datetime.date | datetime.datetime | None) -> datetime.date | None:
    """Parse ISO-8601 dates (YYYY-MM-DD, YYYY/MM/DD, YYYYMMDD) into datetime.date."""
    if value is None:
        return None
    if isinstance(value, datetime.datetime):
        return value.date()
    if isinstance(value, datetime.date):
        return value

    text = str(value).strip()
    if text in _NULL_TOKENS:
        return None

    # Handle timestamps like "2026-04-21 15:47:30" or "2026-04-21T00:00:00Z"
    date_part = text.split("T", 1)[0].split(" ", 1)[0]

    for fmt in ("%Y-%m-%d", "%Y/%m/%d"):
        try:
            return datetime.datetime.strptime(date_part, fmt).date()
        except ValueError:
            continue

    compact = _ISO_YMD_COMPACT_RE.match(date_part)
    if compact:
        return datetime.date(int(compact.group(1)), int(compact.group(2)), int(compact.group(3)))

    return None


def parse_roc_date(value: str | None) -> datetime.date | None:
    """Parse Republic-of-China era dates into Gregorian datetime.date.

    Supported formats:
    - ``1150819`` or ``115/08/19`` or ``115-08-19`` -> ``2026-08-19``
    - ``11507`` or ``115/07`` or ``115-07`` -> last day of month (``2026-07-31``)
    - Falls back to ``parse_iso_date`` for 4-digit Gregorian years.
    """
    if value is None:
        return None
    text = str(value).strip().replace("\u3000", "")
    if text in _NULL_TOKENS:
        return None

    # Check Gregorian ISO formats first (4-digit year).
    iso_date = parse_iso_date(text)
    if iso_date is not None:
        return iso_date

    for pattern in (_ROC_YMD_SEP_RE, _ROC_YMD_COMPACT_RE):
        match = pattern.match(text)
        if match:
            year = int(match.group(1)) + 1911
            month = int(match.group(2))
            day = int(match.group(3))
            return datetime.date(year, month, day)

    for pattern in (_ROC_YM_SEP_RE, _ROC_YM_COMPACT_RE):
        match = pattern.match(text)
        if match:
            year = int(match.group(1)) + 1911
            month = int(match.group(2))
            last_day = calendar.monthrange(year, month)[1]
            return datetime.date(year, month, last_day)

    return None
