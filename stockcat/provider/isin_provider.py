from __future__ import annotations

from stockcat.assembler.stock_symbol_assembler import StockSymbolAssembler
from stockcat.feed.stock_symbol_feed import StockSymbolFeed, StockSymbolFeedBuilder
from stockcat.provider.http_client import HttpClient

ISIN_BASE_URL = "https://isin.twse.com.tw/isin/C_public.jsp"

MARKET_MODES: dict[str, str] = {
    "twse": "2",
    "stock_exchange_market": "2",
    "tpex": "4",
    "otc_market": "4",
}


class IsinProvider:
    """Official TWSE/TPEx ISIN stock symbol provider over HTTPS.

    Fetches ``https://isin.twse.com.tw/isin/C_public.jsp?strMode={2,4}`` and
    reuses StockCat's ``StockSymbolAssembler`` + ``StockSymbolFeedBuilder`` to
    emit ``StockSymbolFeed`` records with exact ``isin_code``, ``listing_date``,
    ``market_category``, ``industry_category``, and ``cfi_code`` fields.
    """

    def __init__(self, http_client: HttpClient | None = None) -> None:
        self._owns_client = http_client is None
        self.http_client = http_client or HttpClient(min_interval_seconds=1.0)
        self.assembler = StockSymbolAssembler()
        self.feed_builder = StockSymbolFeedBuilder()

    def close(self) -> None:
        if self._owns_client:
            self.http_client.close()

    def __enter__(self) -> IsinProvider:
        return self

    def __exit__(self, exc_type, exc, tb) -> None:
        self.close()

    def fetch_stock_symbols(
        self,
        market: str = "all",
        *,
        common_stocks_only: bool = False,
        use_cache: bool = True,
    ) -> StockSymbolFeed:
        """Fetch TWSE (listed), TPEx (OTC), or both stock symbol lists."""
        if market == "all":
            markets = ("twse", "tpex")
        elif market in MARKET_MODES:
            markets = (market,)
        else:
            raise ValueError(f"Unsupported market {market!r}; expected 'all', 'twse', or 'tpex'")

        entries: list[dict] = []
        for market_name in markets:
            mode = MARKET_MODES[market_name]
            raw_html = self.http_client.get_bytes(
                ISIN_BASE_URL,
                params={"strMode": mode},
                use_cache=use_cache,
            )
            dao = self.assembler.assemble({"content": raw_html})
            feed = self.feed_builder.build(dao)
            for row in feed.get():
                if common_stocks_only and row.get("cfi_code") != "ESVUFR":
                    continue
                entries.append(row)

        return StockSymbolFeed(tuple(entries))
