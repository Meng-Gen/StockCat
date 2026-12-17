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
    if text in _NULL_TOKENS or (text and set(text) <= {"-", "－", "—"}):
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


def week_start_date(d: datetime.date) -> datetime.date:
    """Return the Monday of the ISO week containing ``d``."""
    return d - datetime.timedelta(days=d.weekday())


def aggregate_daily_to_weekly_prices(entries: list[dict[str, Any]] | tuple[dict[str, Any], ...]) -> list[dict[str, Any]]:
    """Aggregate daily OHLCV dicts into one ISO-week OHLCV bar per (week_date, stock_symbol)."""
    grouped: dict[tuple[datetime.date, str], list[dict[str, Any]]] = {}
    for entry in entries:
        trade_date = parse_iso_date(entry.get("trade_date"))
        symbol = str(entry.get("stock_symbol", "")).strip()
        if trade_date is None or not symbol:
            continue
        wk = parse_iso_date(entry.get("week_date")) or week_start_date(trade_date)
        grouped.setdefault((wk, symbol), []).append({**entry, "trade_date": trade_date, "stock_symbol": symbol})

    weekly: list[dict[str, Any]] = []
    for (wk, symbol), days in sorted(grouped.items(), key=lambda item: (item[0][1], item[0][0])):
        days.sort(key=lambda r: r["trade_date"])
        valid = [
            r for r in days if r.get("close_price") is not None and float(r["close_price"]) > 0
        ]
        if valid:
            latest_trade_date = valid[-1]["trade_date"]
            open_candidates = [
                float(r["open_price"])
                for r in valid
                if r.get("open_price") is not None and float(r["open_price"]) > 0
            ]
            open_price: float | None = open_candidates[0] if open_candidates else float(valid[0]["close_price"])
            high_price: float | None = max(
                float(r["high_price"])
                if r.get("high_price") is not None and float(r["high_price"]) > 0
                else float(r["close_price"])
                for r in valid
            )
            low_price: float | None = min(
                float(r["low_price"])
                if r.get("low_price") is not None and float(r["low_price"]) > 0
                else float(r["close_price"])
                for r in valid
            )
            close_price: float | None = float(valid[-1]["close_price"])
            spreads = [float(r["spread"]) for r in valid if r.get("spread") is not None]
            spread: float | None = round(sum(spreads), 4) if spreads else None
        else:
            latest_trade_date = days[-1]["trade_date"]
            open_price = None
            high_price = None
            low_price = None
            close_price = None
            spread = None

        volumes = [float(r["volume"]) for r in days if r.get("volume") is not None]
        turnovers = [float(r["turnover"]) for r in days if r.get("turnover") is not None]

        weekly.append(
            {
                "week_date": wk,
                "trade_date": latest_trade_date,
                "stock_symbol": symbol,
                "open_price": open_price,
                "high_price": high_price,
                "low_price": low_price,
                "close_price": close_price,
                "volume": sum(volumes) if volumes else None,
                "turnover": sum(turnovers) if turnovers else None,
                "spread": spread,
            }
        )
    return weekly


def aggregate_daily_to_weekly_valuation(
    entries: list[dict[str, Any]] | tuple[dict[str, Any], ...],
) -> list[dict[str, Any]]:
    """Collapse daily valuation dicts to the latest trading day per (week_date, stock_symbol)."""
    latest_by_week: dict[tuple[datetime.date, str], dict[str, Any]] = {}
    for entry in entries:
        trade_date = parse_iso_date(entry.get("trade_date"))
        symbol = str(entry.get("stock_symbol", "")).strip()
        if trade_date is None or not symbol:
            continue
        wk = parse_iso_date(entry.get("week_date")) or week_start_date(trade_date)
        key = (wk, symbol)
        existing = latest_by_week.get(key)
        if existing is None or trade_date >= existing["trade_date"]:
            latest_by_week[key] = {
                "week_date": wk,
                "trade_date": trade_date,
                "stock_symbol": symbol,
                "pe_ratio": entry.get("pe_ratio"),
                "pb_ratio": entry.get("pb_ratio"),
                "dividend_yield": entry.get("dividend_yield"),
            }

    return [
        latest_by_week[k]
        for k in sorted(latest_by_week.keys(), key=lambda item: (item[1], item[0]))
    ]

