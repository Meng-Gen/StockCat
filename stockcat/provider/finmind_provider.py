from __future__ import annotations

import calendar
import datetime
import os
from collections import defaultdict
from typing import Any

from stockcat.feed.balance_sheet_feed import BalanceSheetFeed
from stockcat.feed.capital_increase_history_feed import CapitalIncreaseHistoryFeed
from stockcat.feed.cash_flow_feed import CashFlowFeed
from stockcat.feed.daily_price_feed import DailyPriceFeed
from stockcat.feed.dividend_policy_feed import DividendPolicyFeed
from stockcat.feed.income_statement_feed import IncomeStatementFeed
from stockcat.feed.operating_revenue_feed import OperatingRevenueFeed
from stockcat.feed.stock_symbol_feed import StockSymbolFeed
from stockcat.feed.valuation_feed import ValuationFeed
from stockcat.feed.weekly_price_feed import WeeklyPriceFeed
from stockcat.provider.base import (
    ApiResponseError,
    RateLimitError,
    aggregate_daily_to_weekly_prices,
    aggregate_daily_to_weekly_valuation,
    parse_iso_date,
    parse_number,
)
from stockcat.provider.http_client import HttpClient

FINMIND_API_URL = "https://api.finmindtrade.com/api/v4/data"

_MARKET_CATEGORY_MAP: dict[str, str] = {
    "twse": "上市",
    "tpex": "上櫃",
    "emerging": "興櫃",
    "rotc": "興櫃",
}


class FinMindProvider:
    """Modern Taiwan stock fundamental data provider backed by FinMind REST API v4.

    Dataset conventions (FinMind v4):
    - ``TaiwanStockBalanceSheet``: quarter-end balances in TWD; ``*_per`` percentage
      rows are automatically excluded.
    - ``TaiwanStockFinancialStatements``: **single-quarter** income statement values
      in TWD (EPS in TWD/share).
    - ``TaiwanStockCashFlowsStatement``: **YTD cumulative** cash flow values in TWD.
    - ``TaiwanStockMonthRevenue``: monthly revenue in TWD.
    - ``TaiwanStockDividend``: dividend policy (supports quarterly dividends).
    - ``TaiwanStockInfo``: stock directory; deduplicated by latest ``date`` per
      ``stock_id`` because stocks graduated from emerging board retain old rows.
    """

    def __init__(
        self,
        *,
        api_token: str | None = None,
        http_client: HttpClient | None = None,
        base_url: str = FINMIND_API_URL,
    ) -> None:
        self.api_token = api_token if api_token is not None else os.environ.get("FINMIND_API_TOKEN", "")
        self.base_url = base_url
        self._owns_client = http_client is None
        # Default polite pacing: 0.5s with token, 1.0s without token.
        default_interval = 0.5 if self.api_token else 1.0
        self.http_client = http_client or HttpClient(min_interval_seconds=default_interval)

    def close(self) -> None:
        if self._owns_client:
            self.http_client.close()

    def __enter__(self) -> FinMindProvider:
        return self

    def __exit__(self, exc_type, exc, tb) -> None:
        self.close()

    def query_dataset(
        self,
        dataset: str,
        *,
        data_id: str | None = None,
        start_date: str | datetime.date | None = None,
        end_date: str | datetime.date | None = None,
        use_cache: bool = True,
    ) -> list[dict[str, Any]]:
        """Query a FinMind v4 dataset and return the raw list of row dicts."""
        params: dict[str, str] = {"dataset": dataset}
        if data_id:
            params["data_id"] = str(data_id)
        if start_date is not None:
            params["start_date"] = self._format_date(start_date)
        if end_date is not None:
            params["end_date"] = self._format_date(end_date)

        headers: dict[str, str] = {}
        if self.api_token:
            headers["Authorization"] = f"Bearer {self.api_token}"

        payload = self.http_client.get_json(
            self.base_url,
            params=params,
            headers=headers or None,
            use_cache=use_cache,
        )
        if not isinstance(payload, dict):
            raise ApiResponseError(f"Unexpected FinMind payload type for {dataset}: {type(payload)}")

        status = payload.get("status")
        msg = str(payload.get("msg", ""))
        if status == 402 or "limit" in msg.lower() and status != 200:
            raise RateLimitError(f"FinMind quota/rate error for {dataset}: {msg}")
        if status != 200:
            raise ApiResponseError(f"FinMind error for {dataset} (status={status}): {msg}")

        rows = payload.get("data", [])
        if not isinstance(rows, list):
            raise ApiResponseError(f"FinMind data field is not a list for {dataset}")
        return rows

    def fetch_stock_symbols(
        self,
        *,
        markets: tuple[str, ...] = ("twse", "tpex"),
        release_date: datetime.date | None = None,
        use_cache: bool = True,
    ) -> StockSymbolFeed:
        """Fetch stock directory from ``TaiwanStockInfo``, deduplicated by latest date."""
        rows = self.query_dataset("TaiwanStockInfo", use_cache=use_cache)
        latest_by_symbol: dict[str, dict[str, Any]] = {}

        for row in rows:
            symbol = str(row.get("stock_id", "")).strip()
            if not symbol:
                continue
            row_date = parse_iso_date(row.get("date")) or datetime.date.min
            existing = latest_by_symbol.get(symbol)
            if existing is None or row_date >= existing["_parsed_date"]:
                latest_by_symbol[symbol] = {**row, "_parsed_date": row_date}

        effective_release = release_date or datetime.date.today()
        entries: list[dict[str, Any]] = []
        for symbol in sorted(latest_by_symbol):
            row = latest_by_symbol[symbol]
            market_key = str(row.get("type", "")).strip().lower()
            if markets and market_key not in markets:
                continue
            entries.append(
                {
                    "stock_symbol": symbol,
                    "release_date": effective_release,
                    "stock_name": str(row.get("stock_name", "")).strip() or None,
                    "isin_code": None,
                    "listing_date": None,
                    "market_category": _MARKET_CATEGORY_MAP.get(market_key, market_key or None),
                    "industry_category": str(row.get("industry_category", "")).strip() or None,
                    "cfi_code": "ESVUFR" if len(symbol) == 4 and symbol.isdigit() else None,
                }
            )

        return StockSymbolFeed(tuple(entries))

    def fetch_operating_revenue(
        self,
        stock_symbol: str,
        start_date: str | datetime.date,
        end_date: str | datetime.date | None = None,
        *,
        use_cache: bool = True,
    ) -> OperatingRevenueFeed:
        """Fetch monthly operating revenue from ``TaiwanStockMonthRevenue`` (in TWD)."""
        rows = self.query_dataset(
            "TaiwanStockMonthRevenue",
            data_id=stock_symbol,
            start_date=start_date,
            end_date=end_date,
            use_cache=use_cache,
        )
        entries: list[dict[str, Any]] = []
        for row in rows:
            rev_year = row.get("revenue_year")
            rev_month = row.get("revenue_month")
            if rev_year is None or rev_month is None:
                continue
            year_int = int(rev_year)
            month_int = int(rev_month)
            last_day = calendar.monthrange(year_int, month_int)[1]
            stmt_date = datetime.date(year_int, month_int, last_day)

            release_date = (
                parse_iso_date(row.get("create_time"))
                or parse_iso_date(row.get("date"))
                or stmt_date
            )
            value = parse_number(row.get("revenue"))
            entries.append(
                {
                    "release_date": release_date,
                    "stock_symbol": str(row.get("stock_id", stock_symbol)).strip(),
                    "stmt_date": stmt_date,
                    "account": "當月營收",
                    "account_order": 1,
                    "value": value,
                }
            )
        return OperatingRevenueFeed(tuple(entries))

    def fetch_balance_sheet(
        self,
        stock_symbol: str,
        start_date: str | datetime.date,
        end_date: str | datetime.date | None = None,
        *,
        release_date: datetime.date | None = None,
        use_cache: bool = True,
    ) -> BalanceSheetFeed:
        """Fetch quarterly balance sheet from ``TaiwanStockBalanceSheet`` (in TWD)."""
        rows = self.query_dataset(
            "TaiwanStockBalanceSheet",
            data_id=stock_symbol,
            start_date=start_date,
            end_date=end_date,
            use_cache=use_cache,
        )
        filtered = [
            row for row in rows if not str(row.get("type", "")).endswith("_per")
        ]
        entries = self._build_statement_entries(
            filtered,
            stock_symbol=stock_symbol,
            release_date=release_date,
        )
        return BalanceSheetFeed(tuple(entries))

    def fetch_income_statement(
        self,
        stock_symbol: str,
        start_date: str | datetime.date,
        end_date: str | datetime.date | None = None,
        *,
        release_date: datetime.date | None = None,
        use_cache: bool = True,
    ) -> IncomeStatementFeed:
        """Fetch single-quarter income statement from ``TaiwanStockFinancialStatements`` (in TWD)."""
        rows = self.query_dataset(
            "TaiwanStockFinancialStatements",
            data_id=stock_symbol,
            start_date=start_date,
            end_date=end_date,
            use_cache=use_cache,
        )
        entries = self._build_statement_entries(
            rows,
            stock_symbol=stock_symbol,
            release_date=release_date,
        )
        return IncomeStatementFeed(tuple(entries))

    def fetch_cash_flow(
        self,
        stock_symbol: str,
        start_date: str | datetime.date,
        end_date: str | datetime.date | None = None,
        *,
        release_date: datetime.date | None = None,
        use_cache: bool = True,
    ) -> CashFlowFeed:
        """Fetch YTD cumulative cash flow statement from ``TaiwanStockCashFlowsStatement`` (in TWD)."""
        rows = self.query_dataset(
            "TaiwanStockCashFlowsStatement",
            data_id=stock_symbol,
            start_date=start_date,
            end_date=end_date,
            use_cache=use_cache,
        )
        entries = self._build_statement_entries(
            rows,
            stock_symbol=stock_symbol,
            release_date=release_date,
        )
        return CashFlowFeed(tuple(entries))

    def fetch_dividend_policy(
        self,
        stock_symbol: str,
        start_date: str | datetime.date,
        end_date: str | datetime.date | None = None,
        *,
        use_cache: bool = True,
    ) -> DividendPolicyFeed:
        """Fetch dividend policy from ``TaiwanStockDividend`` (supports quarterly payouts)."""
        rows = self.query_dataset(
            "TaiwanStockDividend",
            data_id=stock_symbol,
            start_date=start_date,
            end_date=end_date,
            use_cache=use_cache,
        )
        entries: list[dict[str, Any]] = []
        for row in rows:
            stmt_date = parse_iso_date(row.get("date"))
            if stmt_date is None:
                continue
            release_date = parse_iso_date(row.get("AnnouncementDate")) or stmt_date
            symbol = str(row.get("stock_id", stock_symbol)).strip()

            cash_earnings = parse_number(row.get("CashEarningsDistribution")) or 0.0
            cash_surplus = parse_number(row.get("CashStatutorySurplus")) or 0.0
            cash_total = round(cash_earnings + cash_surplus, 6)

            stock_earnings = parse_number(row.get("StockEarningsDistribution"))
            stock_surplus = parse_number(row.get("StockStatutorySurplus"))
            emp_ratio = parse_number(row.get("RatioOfEmployeeStockDividend"))

            accounts = (
                ("現金股利", 1, cash_total),
                ("盈餘配股", 2, stock_earnings),
                ("公積配股", 3, stock_surplus),
                ("員工配股率", 4, emp_ratio),
            )
            for account_name, account_order, value in accounts:
                entries.append(
                    {
                        "release_date": release_date,
                        "stock_symbol": symbol,
                        "stmt_date": stmt_date,
                        "account": account_name,
                        "account_order": account_order,
                        "value": value,
                    }
                )
        return DividendPolicyFeed(tuple(entries))

    def fetch_capital_increase_history(
        self,
        stock_symbol: str,
        start_date: str | datetime.date,
        end_date: str | datetime.date | None = None,
        *,
        use_cache: bool = True,
    ) -> CapitalIncreaseHistoryFeed:
        """Derive capital increase events from ``TaiwanStockDividend`` records.

        Emits rows only for dates where cash capital increase shares or stock
        dividends (from retained earnings / statutory & capital surplus) are > 0.
        """
        rows = self.query_dataset(
            "TaiwanStockDividend",
            data_id=stock_symbol,
            start_date=start_date,
            end_date=end_date,
            use_cache=use_cache,
        )
        entries: list[dict[str, Any]] = []
        for row in rows:
            stmt_date = parse_iso_date(row.get("date"))
            if stmt_date is None:
                continue
            cash_inc = parse_number(row.get("TotalNumberOfCashCapitalIncrease")) or 0.0
            earnings_inc = parse_number(row.get("StockEarningsDistribution")) or 0.0
            surplus_inc = parse_number(row.get("StockStatutorySurplus")) or 0.0

            if cash_inc == 0.0 and earnings_inc == 0.0 and surplus_inc == 0.0:
                continue

            release_date = parse_iso_date(row.get("AnnouncementDate")) or stmt_date
            symbol = str(row.get("stock_id", stock_symbol)).strip()
            accounts = (
                ("現金增資", 1, cash_inc),
                ("盈餘轉增資", 2, earnings_inc),
                ("公積及其他", 3, surplus_inc),
            )
            for account_name, account_order, value in accounts:
                entries.append(
                    {
                        "release_date": release_date,
                        "stock_symbol": symbol,
                        "stmt_date": stmt_date,
                        "account": account_name,
                        "account_order": account_order,
                        "value": value,
                    }
                )
        return CapitalIncreaseHistoryFeed(tuple(entries))

    def fetch_daily_price(
        self,
        stock_symbol: str,
        start_date: str | datetime.date,
        end_date: str | datetime.date | None = None,
        *,
        use_cache: bool = True,
    ) -> DailyPriceFeed:
        """Fetch historical daily OHLCV prices from ``TaiwanStockPrice``."""
        rows = self.query_dataset(
            "TaiwanStockPrice",
            data_id=stock_symbol,
            start_date=start_date,
            end_date=end_date,
            use_cache=use_cache,
        )
        entries: list[dict[str, Any]] = []
        for row in rows:
            trade_date = parse_iso_date(row.get("date"))
            if trade_date is None:
                continue
            entries.append(
                {
                    "trade_date": trade_date,
                    "stock_symbol": str(row.get("stock_id", stock_symbol)).strip(),
                    "open_price": parse_number(row.get("open")),
                    "high_price": parse_number(row.get("max")),
                    "low_price": parse_number(row.get("min")),
                    "close_price": parse_number(row.get("close")),
                    "volume": parse_number(row.get("Trading_Volume")),
                    "turnover": parse_number(row.get("Trading_money")),
                    "spread": parse_number(row.get("spread")),
                }
            )
        return DailyPriceFeed(tuple(entries))

    def fetch_weekly_price(
        self,
        stock_symbol: str,
        start_date: str | datetime.date,
        end_date: str | datetime.date | None = None,
        *,
        use_cache: bool = True,
    ) -> WeeklyPriceFeed:
        """Fetch historical daily prices from ``TaiwanStockPrice`` and aggregate to ISO-week OHLCV bars."""
        daily_feed = self.fetch_daily_price(
            stock_symbol,
            start_date,
            end_date,
            use_cache=use_cache,
        )
        return WeeklyPriceFeed(tuple(aggregate_daily_to_weekly_prices(daily_feed.get())))

    def fetch_valuation(
        self,
        stock_symbol: str,
        start_date: str | datetime.date,
        end_date: str | datetime.date | None = None,
        *,
        use_cache: bool = True,
    ) -> ValuationFeed:
        """Fetch P/E, P/B, and dividend yield from ``TaiwanStockPER`` collapsed to weekly snapshots."""
        rows = self.query_dataset(
            "TaiwanStockPER",
            data_id=stock_symbol,
            start_date=start_date,
            end_date=end_date,
            use_cache=use_cache,
        )
        entries: list[dict[str, Any]] = []
        for row in rows:
            trade_date = parse_iso_date(row.get("date"))
            if trade_date is None:
                continue
            entries.append(
                {
                    "trade_date": trade_date,
                    "stock_symbol": str(row.get("stock_id", stock_symbol)).strip(),
                    "pe_ratio": parse_number(row.get("PER")),
                    "pb_ratio": parse_number(row.get("PBR")),
                    "dividend_yield": parse_number(row.get("dividend_yield")),
                }
            )
        return ValuationFeed(tuple(aggregate_daily_to_weekly_valuation(entries)))

    def _build_statement_entries(
        self,
        rows: list[dict[str, Any]],
        *,
        stock_symbol: str,
        release_date: datetime.date | None,
    ) -> list[dict[str, Any]]:
        effective_release = release_date or datetime.date.today()
        grouped: dict[datetime.date, list[dict[str, Any]]] = defaultdict(list)
        for row in rows:
            stmt_date = parse_iso_date(row.get("date"))
            if stmt_date is None:
                continue
            grouped[stmt_date].append(row)

        entries: list[dict[str, Any]] = []
        for stmt_date in sorted(grouped):
            for order, row in enumerate(grouped[stmt_date], start=1):
                account = (
                    str(row.get("origin_name", "")).strip()
                    or str(row.get("type", "")).strip()
                )
                if not account:
                    continue
                entries.append(
                    {
                        "release_date": effective_release,
                        "stock_symbol": str(row.get("stock_id", stock_symbol)).strip(),
                        "stmt_date": stmt_date,
                        "account": account,
                        "account_order": order,
                        "value": parse_number(row.get("value")),
                    }
                )
        return entries

    @staticmethod
    def _format_date(value: str | datetime.date) -> str:
        if isinstance(value, datetime.datetime):
            return value.date().isoformat()
        if isinstance(value, datetime.date):
            return value.isoformat()
        return str(value).strip()
