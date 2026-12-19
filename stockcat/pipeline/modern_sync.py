from __future__ import annotations

import datetime
import logging
from pathlib import Path
from typing import Any

from stockcat.database.database import Database
from stockcat.feed.aries_feed import AriesFeed
from stockcat.provider.finmind_provider import FinMindProvider
from stockcat.provider.http_client import HttpClient
from stockcat.provider.isin_provider import IsinProvider
from stockcat.provider.openapi_provider import TwseTpexOpenApiProvider

SUPPORTED_DATASETS = (
    "stock_symbol",
    "operating_revenue",
    "balance_sheet",
    "income_statement",
    "cash_flow",
    "dividend_policy",
    "capital_increase_history",
    "daily_price",
    "weekly_price",
    "valuation",
)

DEFAULT_SOURCE_BY_DATASET: dict[str, str] = {
    "stock_symbol": "isin",
    "operating_revenue": "finmind",
    "balance_sheet": "finmind",
    "income_statement": "finmind",
    "cash_flow": "finmind",
    "dividend_policy": "finmind",
    "capital_increase_history": "finmind",
    "daily_price": "finmind",
    "weekly_price": "finmind",
    "valuation": "finmind",
}


class ModernSyncService:
    """High-level orchestrator connecting modern providers to StockCat feeds & PostgreSQL."""

    def __init__(
        self,
        *,
        isin_provider: IsinProvider | None = None,
        finmind_provider: FinMindProvider | None = None,
        openapi_provider: TwseTpexOpenApiProvider | None = None,
        database: Database | None = None,
        database_url: str | None = None,
        cache_dir: str | Path | None = None,
        api_token: str | None = None,
        request_delay: float = 0.5,
    ) -> None:
        if request_delay < 0:
            raise ValueError(f"request_delay must be >= 0, got {request_delay}")
        self.logger = logging.getLogger(__name__)
        self.request_delay = request_delay
        self._owns_client = (
            isin_provider is None
            and finmind_provider is None
            and openapi_provider is None
        )
        shared_client = (
            HttpClient(cache_dir=cache_dir, min_interval_seconds=request_delay)
            if self._owns_client
            else None
        )
        self._shared_client = shared_client
        self.isin_provider = isin_provider or IsinProvider(http_client=shared_client)
        self.finmind_provider = finmind_provider or FinMindProvider(
            api_token=api_token,
            http_client=shared_client,
        )
        self.openapi_provider = openapi_provider or TwseTpexOpenApiProvider(
            http_client=shared_client,
        )
        self._database = database
        self._database_url = database_url

    def close(self) -> None:
        if self._shared_client is not None:
            self._shared_client.close()
        else:
            self.isin_provider.close()
            self.finmind_provider.close()
            self.openapi_provider.close()

    def __enter__(self) -> ModernSyncService:
        return self

    def __exit__(self, exc_type: Any, exc: Any, tb: Any) -> None:
        self.close()

    def fetch(
        self,
        dataset: str,
        *,
        source: str | None = None,
        symbols: list[str] | None = None,
        start_date: str | datetime.date | None = None,
        end_date: str | datetime.date | None = None,
        incremental: bool = False,
        lookback_days: int = 0,
        market: str = "all",
        common_stocks_only: bool = True,
        use_cache: bool = True,
    ) -> AriesFeed:
        """Fetch and normalize a dataset into the corresponding StockCat Feed."""
        if dataset not in SUPPORTED_DATASETS:
            raise ValueError(
                f"Unsupported dataset {dataset!r}; expected one of {', '.join(SUPPORTED_DATASETS)}"
            )

        effective_source = source or DEFAULT_SOURCE_BY_DATASET[dataset]

        if dataset == "stock_symbol":
            if effective_source == "isin":
                return self.isin_provider.fetch_stock_symbols(
                    market=market,
                    common_stocks_only=common_stocks_only,
                    use_cache=use_cache,
                )
            if effective_source == "finmind":
                markets = ("twse", "tpex") if market == "all" else (market,)
                return self.finmind_provider.fetch_stock_symbols(
                    markets=markets,
                    use_cache=use_cache,
                )
            if effective_source == "openapi":
                return self.openapi_provider.fetch_latest_company_profiles(
                    market=market,
                    use_cache=use_cache,
                )
            raise ValueError(f"Unsupported source {effective_source!r} for dataset 'stock_symbol'")

        if effective_source == "openapi":
            if dataset == "operating_revenue":
                return self.openapi_provider.fetch_latest_operating_revenue(
                    market=market,
                    use_cache=use_cache,
                )
            if dataset == "dividend_policy":
                return self.openapi_provider.fetch_latest_dividends(use_cache=use_cache)
            if dataset == "daily_price":
                return self.openapi_provider.fetch_latest_daily_price(
                    market=market,
                    use_cache=use_cache,
                )
            if dataset == "weekly_price":
                return self.openapi_provider.fetch_latest_weekly_price(
                    market=market,
                    use_cache=use_cache,
                )
            if dataset == "valuation":
                return self.openapi_provider.fetch_latest_valuation(
                    market=market,
                    use_cache=use_cache,
                )
            raise ValueError(
                f"OpenAPI snapshot source does not support dataset {dataset!r}; use --source finmind"
            )

        if effective_source != "finmind":
            raise ValueError(f"Unsupported source {effective_source!r} for dataset {dataset!r}")

        if not symbols:
            raise ValueError(f"At least one --symbol is required when fetching {dataset!r} from finmind")

        from stockcat.provider.base import parse_iso_date, week_start_date

        fallback_start = (
            parse_iso_date(start_date)
            if start_date is not None
            else datetime.date(datetime.date.today().year - 1, 1, 1)
        )
        assert fallback_start is not None

        latest_dates: dict[str, datetime.date] = {}
        if incremental:
            if self._database is not None:
                latest_dates = self._database.get_latest_stmt_dates(dataset)
            else:
                with Database(self._database_url) as db:
                    latest_dates = db.get_latest_stmt_dates(dataset)

        fetcher_map = {
            "operating_revenue": self.finmind_provider.fetch_operating_revenue,
            "balance_sheet": self.finmind_provider.fetch_balance_sheet,
            "income_statement": self.finmind_provider.fetch_income_statement,
            "cash_flow": self.finmind_provider.fetch_cash_flow,
            "dividend_policy": self.finmind_provider.fetch_dividend_policy,
            "capital_increase_history": self.finmind_provider.fetch_capital_increase_history,
            "daily_price": self.finmind_provider.fetch_daily_price,
            "weekly_price": self.finmind_provider.fetch_weekly_price,
            "valuation": self.finmind_provider.fetch_valuation,
        }
        fetcher = fetcher_map[dataset]

        combined: list[dict[str, Any]] = []
        feed_cls: type[AriesFeed] | None = None
        for symbol in symbols:
            if incremental and symbol in latest_dates:
                latest = latest_dates[symbol]
                if lookback_days > 0:
                    symbol_start = latest - datetime.timedelta(days=lookback_days)
                elif dataset == "weekly_price":
                    # Re-fetch from Monday so an incomplete current week gets full OHLCV
                    symbol_start = week_start_date(latest)
                else:
                    symbol_start = latest + datetime.timedelta(days=1)
            else:
                symbol_start = fallback_start
            self.logger.info("Fetching %s for %s from FinMind (start=%s)", dataset, symbol, symbol_start)
            feed = fetcher(symbol, symbol_start, end_date, use_cache=use_cache)
            feed_cls = type(feed)
            combined.extend(feed.get())

        assert feed_cls is not None
        return feed_cls(tuple(combined))

    def sync(
        self,
        dataset: str,
        *,
        store: bool = False,
        **fetch_kwargs: Any,
    ) -> AriesFeed:
        """Fetch a dataset and optionally persist it into the configured database."""
        feed = self.fetch(dataset, **fetch_kwargs)
        if store:
            if self._database is not None:
                self._database.store(feed)
            else:
                with Database(self._database_url) as db:
                    db.store(feed)
        return feed
