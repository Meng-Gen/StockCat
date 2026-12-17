from __future__ import annotations

import datetime
from typing import Any

from stockcat.feed.daily_price_feed import DailyPriceFeed
from stockcat.feed.dividend_policy_feed import DividendPolicyFeed
from stockcat.feed.operating_revenue_feed import OperatingRevenueFeed
from stockcat.feed.stock_symbol_feed import StockSymbolFeed
from stockcat.feed.valuation_feed import ValuationFeed
from stockcat.feed.weekly_price_feed import WeeklyPriceFeed
from stockcat.provider.base import (
    ApiResponseError,
    aggregate_daily_to_weekly_prices,
    aggregate_daily_to_weekly_valuation,
    clean_record_keys,
    parse_number,
    parse_roc_date,
)
from stockcat.provider.http_client import HttpClient

TWSE_OPENAPI_BASE = "https://openapi.twse.com.tw/v1"
TPEX_OPENAPI_BASE = "https://www.tpex.org.tw/openapi/v1"


class TwseTpexOpenApiProvider:
    """Official zero-auth TWSE & TPEx OpenAPI provider (latest-period snapshots).

    Note: TWSE (``openapi.twse.com.tw/v1/opendata/t187ap*``) and TPEx
    (``www.tpex.org.tw/openapi/v1/mopsfin_t187ap*``) return whole-market
    snapshots of the latest period only — they do not support historical
    date-range queries. Use ``FinMindProvider`` for historical backfill.
    """

    def __init__(
        self,
        *,
        http_client: HttpClient | None = None,
        twse_base_url: str = TWSE_OPENAPI_BASE,
        tpex_base_url: str = TPEX_OPENAPI_BASE,
        revenue_unit_multiplier: float = 1000.0,
    ) -> None:
        self._owns_client = http_client is None
        self.http_client = http_client or HttpClient(min_interval_seconds=1.0)
        self.twse_base_url = twse_base_url.rstrip("/")
        self.tpex_base_url = tpex_base_url.rstrip("/")
        # Official OpenAPI reports monthly revenue in thousand TWD; default
        # multiplier 1000.0 normalizes to TWD (consistent with FinMind).
        self.revenue_unit_multiplier = revenue_unit_multiplier

    def close(self) -> None:
        if self._owns_client:
            self.http_client.close()

    def __enter__(self) -> TwseTpexOpenApiProvider:
        return self

    def __exit__(self, exc_type, exc, tb) -> None:
        self.close()

    def fetch_latest_operating_revenue(
        self,
        market: str = "all",
        *,
        use_cache: bool = True,
    ) -> OperatingRevenueFeed:
        """Fetch the latest monthly operating revenue snapshot for TWSE and/or TPEx."""
        endpoints = self._select_endpoints(
            market,
            twse_url=f"{self.twse_base_url}/opendata/t187ap05_L",
            tpex_url=f"{self.tpex_base_url}/mopsfin_t187ap05_O",
        )

        entries: list[dict[str, Any]] = []
        for _mkt, url in endpoints:
            rows = self._fetch_json_list(url, use_cache=use_cache)
            for raw_row in rows:
                row = clean_record_keys(raw_row)
                symbol = self._first_non_empty(row, "公司代號", "SecuritiesCompanyCode")
                if not symbol:
                    continue
                stmt_date = parse_roc_date(self._first_non_empty(row, "資料年月", "YearMonth"))
                if stmt_date is None:
                    continue
                release_date = (
                    parse_roc_date(self._first_non_empty(row, "出表日期", "Date"))
                    or datetime.date.today()
                )
                raw_rev = parse_number(
                    self._first_non_empty(row, "營業收入-當月營收", "當月營收", "Revenue")
                )
                value = raw_rev * self.revenue_unit_multiplier if raw_rev is not None else None
                entries.append(
                    {
                        "release_date": release_date,
                        "stock_symbol": symbol,
                        "stmt_date": stmt_date,
                        "account": "當月營收",
                        "account_order": 1,
                        "value": value,
                    }
                )
        return OperatingRevenueFeed(tuple(entries))

    def fetch_latest_company_profiles(
        self,
        market: str = "all",
        *,
        use_cache: bool = True,
    ) -> StockSymbolFeed:
        """Fetch latest TWSE/TPEx company master records (``t187ap03_L`` / ``mopsfin_t187ap03_O``)."""
        endpoints = self._select_endpoints(
            market,
            twse_url=f"{self.twse_base_url}/opendata/t187ap03_L",
            tpex_url=f"{self.tpex_base_url}/mopsfin_t187ap03_O",
        )

        entries: list[dict[str, Any]] = []
        for mkt, url in endpoints:
            rows = self._fetch_json_list(url, use_cache=use_cache)
            market_label = "上市" if mkt == "twse" else "上櫃"
            for raw_row in rows:
                row = clean_record_keys(raw_row)
                symbol = self._first_non_empty(row, "公司代號", "SecuritiesCompanyCode")
                if not symbol:
                    continue
                release_date = (
                    parse_roc_date(self._first_non_empty(row, "出表日期", "Date"))
                    or datetime.date.today()
                )
                listing_date = parse_roc_date(
                    self._first_non_empty(row, "上市日期", "上櫃日期", "DateOfListing")
                )
                stock_name = self._first_non_empty(
                    row, "公司簡稱", "CompanyAbbreviation", "公司名稱", "CompanyName"
                )
                industry = self._first_non_empty(row, "產業別", "IndustryCategory")
                entries.append(
                    {
                        "stock_symbol": symbol,
                        "release_date": release_date,
                        "stock_name": stock_name,
                        "isin_code": None,
                        "listing_date": listing_date,
                        "market_category": market_label,
                        "industry_category": industry,
                        "cfi_code": "ESVUFR" if len(symbol) == 4 and symbol.isdigit() else None,
                    }
                )
        return StockSymbolFeed(tuple(entries))

    def fetch_latest_dividends(self, *, use_cache: bool = True) -> DividendPolicyFeed:
        """Fetch TWSE listed companies' latest dividend distribution (``t187ap45_L``)."""
        url = f"{self.twse_base_url}/opendata/t187ap45_L"
        rows = self._fetch_json_list(url, use_cache=use_cache)

        entries: list[dict[str, Any]] = []
        for raw_row in rows:
            row = clean_record_keys(raw_row)
            symbol = self._first_non_empty(row, "公司代號", "SecuritiesCompanyCode")
            if not symbol:
                continue
            release_date = (
                parse_roc_date(self._first_non_empty(row, "出表日期", "公告日期"))
                or datetime.date.today()
            )
            stmt_date = (
                parse_roc_date(self._first_non_empty(row, "董事會決議日期", "股東會日期"))
                or release_date
            )
            cash_earnings = parse_number(self._first_non_empty(row, "股東配發-盈餘分配之現金股利(元/股)")) or 0.0
            cash_surplus = parse_number(self._first_non_empty(row, "股東配發-法定盈餘公積、資本公積發放之現金(元/股)")) or 0.0
            cash_total = round(cash_earnings + cash_surplus, 6)

            stock_earnings = parse_number(self._first_non_empty(row, "股東配發-盈餘轉增資配股(元/股)"))
            stock_surplus = parse_number(self._first_non_empty(row, "股東配發-法定盈餘公積、資本公積轉增資配股(元/股)"))

            accounts = (
                ("現金股利", 1, cash_total),
                ("盈餘配股", 2, stock_earnings),
                ("公積配股", 3, stock_surplus),
                ("員工配股率", 4, None),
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

    def fetch_latest_daily_price(
        self,
        market: str = "all",
        *,
        use_cache: bool = True,
    ) -> DailyPriceFeed:
        """Fetch latest daily OHLCV snapshot from TWSE STOCK_DAY_ALL and/or TPEx close quotes."""
        endpoints = self._select_endpoints(
            market,
            twse_url=f"{self.twse_base_url}/exchangeReport/STOCK_DAY_ALL",
            tpex_url=f"{self.tpex_base_url}/tpex_mainboard_daily_close_quotes",
        )
        entries: list[dict[str, Any]] = []
        for _mkt, url in endpoints:
            rows = self._fetch_json_list(url, use_cache=use_cache)
            for raw_row in rows:
                row = clean_record_keys(raw_row)
                symbol = self._first_non_empty(row, "Code", "SecuritiesCompanyCode")
                if not symbol:
                    continue
                trade_date = parse_roc_date(self._first_non_empty(row, "Date")) or datetime.date.today()
                entries.append(
                    {
                        "trade_date": trade_date,
                        "stock_symbol": symbol,
                        "open_price": parse_number(self._first_non_empty(row, "OpeningPrice", "Open")),
                        "high_price": parse_number(self._first_non_empty(row, "HighestPrice", "High")),
                        "low_price": parse_number(self._first_non_empty(row, "LowestPrice", "Low")),
                        "close_price": parse_number(self._first_non_empty(row, "ClosingPrice", "Close")),
                        "volume": parse_number(self._first_non_empty(row, "TradeVolume", "TradingShares")),
                        "turnover": parse_number(self._first_non_empty(row, "TradeValue", "TransactionAmount")),
                        "spread": parse_number(self._first_non_empty(row, "Change")),
                    }
                )
        return DailyPriceFeed(tuple(entries))

    def fetch_latest_weekly_price(
        self,
        market: str = "all",
        *,
        use_cache: bool = True,
    ) -> WeeklyPriceFeed:
        """Fetch latest daily OHLCV snapshot and normalize to current ISO-week bars."""
        daily_feed = self.fetch_latest_daily_price(market=market, use_cache=use_cache)
        return WeeklyPriceFeed(tuple(aggregate_daily_to_weekly_prices(daily_feed.get())))

    def fetch_latest_valuation(
        self,
        market: str = "all",
        *,
        use_cache: bool = True,
    ) -> ValuationFeed:
        """Fetch latest P/E, P/B, and dividend yield snapshot normalized to weekly valuation rows."""
        endpoints = self._select_endpoints(
            market,
            twse_url=f"{self.twse_base_url}/exchangeReport/BWIBBU_ALL",
            tpex_url=f"{self.tpex_base_url}/tpex_mainboard_peratio_analysis",
        )
        entries: list[dict[str, Any]] = []
        for _mkt, url in endpoints:
            rows = self._fetch_json_list(url, use_cache=use_cache)
            for raw_row in rows:
                row = clean_record_keys(raw_row)
                symbol = self._first_non_empty(row, "Code", "SecuritiesCompanyCode")
                if not symbol:
                    continue
                trade_date = parse_roc_date(self._first_non_empty(row, "Date")) or datetime.date.today()
                entries.append(
                    {
                        "trade_date": trade_date,
                        "stock_symbol": symbol,
                        "pe_ratio": parse_number(self._first_non_empty(row, "PEratio", "PriceEarningRatio")),
                        "pb_ratio": parse_number(self._first_non_empty(row, "PBratio", "PriceBookRatio")),
                        "dividend_yield": parse_number(
                            self._first_non_empty(row, "DividendYield", "YieldRatio")
                        ),
                    }
                )
        return ValuationFeed(tuple(aggregate_daily_to_weekly_valuation(entries)))

    def _fetch_json_list(self, url: str, *, use_cache: bool) -> list[dict[str, Any]]:
        payload = self.http_client.get_json(url, use_cache=use_cache)
        if not isinstance(payload, list):
            raise ApiResponseError(f"Expected JSON list from {url}, got {type(payload).__name__}")
        return payload

    @staticmethod
    def _select_endpoints(
        market: str,
        *,
        twse_url: str,
        tpex_url: str,
    ) -> list[tuple[str, str]]:
        if market == "all":
            return [("twse", twse_url), ("tpex", tpex_url)]
        if market in ("twse", "stock_exchange_market"):
            return [("twse", twse_url)]
        if market in ("tpex", "otc_market"):
            return [("tpex", tpex_url)]
        raise ValueError(f"Unsupported market {market!r}; expected 'all', 'twse', or 'tpex'")

    @staticmethod
    def _first_non_empty(row: dict[str, Any], *keys: str) -> str | None:
        for key in keys:
            val = row.get(key)
            if val is not None:
                text = str(val).strip()
                if text:
                    return text
        return None
