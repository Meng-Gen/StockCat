import datetime
import unittest

import httpx

from stockcat.feed.dividend_policy_feed import DividendPolicyFeed
from stockcat.feed.operating_revenue_feed import OperatingRevenueFeed
from stockcat.feed.stock_symbol_feed import StockSymbolFeed
from stockcat.provider.http_client import HttpClient
from stockcat.provider.openapi_provider import TwseTpexOpenApiProvider


class TwseTpexOpenApiProviderTest(unittest.TestCase):
    def _make_provider(self, routes: dict[str, list]):
        def handler(request: httpx.Request) -> httpx.Response:
            path = request.url.path
            for suffix, body in routes.items():
                if path.endswith(suffix):
                    return httpx.Response(200, json=body)
            return httpx.Response(404)

        client = HttpClient(transport=httpx.MockTransport(handler))
        return TwseTpexOpenApiProvider(http_client=client)

    def test_fetch_latest_operating_revenue_both_markets(self):
        provider = self._make_provider(
            {
                "/opendata/t187ap05_L": [
                    {
                        "出表日期 ": "1151110",
                        "資料年月": "11510",
                        "公司代號": "2330",
                        "營業收入-當月營收": "586890319",
                    }
                ],
                "/mopsfin_t187ap05_O": [
                    {
                        "出表日期": "1151110",
                        "資料年月": "11510",
                        "公司代號": "6894",
                        "營業收入-當月營收": "123456",
                    }
                ],
            }
        )
        feed = provider.fetch_latest_operating_revenue(market="all")
        self.assertIsInstance(feed, OperatingRevenueFeed)
        rows = {r["stock_symbol"]: r for r in feed.get()}
        self.assertEqual(set(rows.keys()), {"2330", "6894"})
        self.assertEqual(rows["2330"]["stmt_date"], datetime.date(2026, 10, 31))
        self.assertEqual(rows["2330"]["release_date"], datetime.date(2026, 11, 10))
        self.assertEqual(rows["2330"]["value"], 586890319000.0)
        self.assertEqual(rows["6894"]["value"], 123456000.0)

    def test_fetch_latest_company_profiles_reconciles_chinese_and_english_keys(self):
        provider = self._make_provider(
            {
                "/opendata/t187ap03_L": [
                    {
                        "出表日期": "1151217",
                        "公司代號": "2330",
                        "公司簡稱": "台積電",
                        "產業別": "24",
                        "上市日期": "19940905",
                    }
                ],
                "/mopsfin_t187ap03_O": [
                    {
                        "Date": "1151217",
                        "SecuritiesCompanyCode": "6894",
                        "CompanyAbbreviation": "衛司特",
                        "IndustryCategory": "35",
                        "DateOfListing": "20231129",
                    }
                ],
            }
        )
        feed = provider.fetch_latest_company_profiles(market="all")
        self.assertIsInstance(feed, StockSymbolFeed)
        rows = {r["stock_symbol"]: r for r in feed.get()}
        self.assertEqual(rows["2330"]["market_category"], "上市")
        self.assertEqual(rows["2330"]["listing_date"], datetime.date(1994, 9, 5))
        self.assertEqual(rows["6894"]["market_category"], "上櫃")
        self.assertEqual(rows["6894"]["listing_date"], datetime.date(2023, 11, 29))

    def test_fetch_latest_dividends(self):
        provider = self._make_provider(
            {
                "/opendata/t187ap45_L": [
                    {
                        "出表日期": "1150515",
                        "公司代號": "2330",
                        "董事會決議日期": "1150512",
                        "股東配發-盈餘分配之現金股利(元/股)": "4.5",
                        "股東配發-法定盈餘公積、資本公積發放之現金(元/股)": "0",
                        "股東配發-盈餘轉增資配股(元/股)": "0",
                        "股東配發-法定盈餘公積、資本公積轉增資配股(元/股)": "－",
                    }
                ]
            }
        )
        feed = provider.fetch_latest_dividends()
        self.assertIsInstance(feed, DividendPolicyFeed)
        rows = feed.get()
        self.assertEqual(len(rows), 4)
        self.assertEqual(rows[0]["stmt_date"], datetime.date(2026, 5, 12))
        self.assertEqual(rows[0]["account"], "現金股利")
        self.assertEqual(rows[0]["value"], 4.5)
        self.assertIsNone(rows[2]["value"])


if __name__ == "__main__":
    unittest.main()
