import datetime
import unittest
from pathlib import Path

import httpx

from stockcat.feed.stock_symbol_feed import StockSymbolFeed
from stockcat.provider.http_client import HttpClient
from stockcat.provider.isin_provider import IsinProvider

FIXTURE_DIR = Path("./stockcat/tests/unit/data/stock_symbol")


class IsinProviderTest(unittest.TestCase):
    def _build_provider(self) -> IsinProvider:
        twse_bytes = (FIXTURE_DIR / "stock_exchange_market.html").read_bytes()
        otc_bytes = (FIXTURE_DIR / "otc_market.html").read_bytes()

        def handler(request: httpx.Request) -> httpx.Response:
            self.assertEqual(request.url.scheme, "https")
            mode = request.url.params.get("strMode")
            if mode == "2":
                return httpx.Response(200, content=twse_bytes)
            if mode == "4":
                return httpx.Response(200, content=otc_bytes)
            return httpx.Response(404)

        client = HttpClient(transport=httpx.MockTransport(handler))
        return IsinProvider(http_client=client)

    def test_fetch_twse_common_stocks(self):
        provider = self._build_provider()
        feed = provider.fetch_stock_symbols(market="twse", common_stocks_only=True)

        self.assertIsInstance(feed, StockSymbolFeed)
        rows = feed.get()
        self.assertGreater(len(rows), 500)
        self.assertTrue(all(r["cfi_code"] == "ESVUFR" for r in rows))

        tsmc = next(r for r in rows if r["stock_symbol"] == "2330")
        self.assertEqual(tsmc["stock_name"], "台積電")
        self.assertEqual(tsmc["market_category"], "上市")
        self.assertEqual(tsmc["listing_date"], datetime.date(1994, 9, 5))

    def test_fetch_all_markets(self):
        provider = self._build_provider()
        feed = provider.fetch_stock_symbols(market="all", common_stocks_only=True)
        markets = {r["market_category"] for r in feed.get()}
        self.assertEqual(markets, {"上市", "上櫃"})

    def test_default_is_common_stocks_only(self):
        provider = self._build_provider()
        default_rows = provider.fetch_stock_symbols(market="twse").get()
        all_rows = provider.fetch_stock_symbols(market="twse", common_stocks_only=False).get()
        self.assertTrue(all(r["cfi_code"] == "ESVUFR" for r in default_rows))
        self.assertGreater(len(all_rows), len(default_rows))

    def test_invalid_market_raises_value_error(self):
        provider = self._build_provider()
        with self.assertRaises(ValueError):
            provider.fetch_stock_symbols(market="invalid")


if __name__ == "__main__":
    unittest.main()
