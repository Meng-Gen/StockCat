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

    def test_fetch_latest_daily_price_both_markets_and_dash_placeholders(self):
        from stockcat.feed.daily_price_feed import DailyPriceFeed

        provider = self._make_provider(
            {
                "/exchangeReport/STOCK_DAY_ALL": [
                    {
                        "Date": "1151118",
                        "Code": "2330",
                        "Name": "台積電",
                        "TradeVolume": "35,000,000",
                        "TradeValue": "36,750,000,000",
                        "OpeningPrice": "1040.00",
                        "HighestPrice": "1055.00",
                        "LowestPrice": "1035.00",
                        "ClosingPrice": "1050.00",
                        "Change": "+15.00",
                        "Transaction": "42000",
                    }
                ],
                "/tpex_mainboard_daily_close_quotes": [
                    {
                        "Date": "1151118",
                        "SecuritiesCompanyCode": "6894",
                        "CompanyName": "衛司特",
                        "Close": "----",
                        "Change": "---",
                        "Open": "----",
                        "High": "----",
                        "Low": "----",
                        "TradingShares": "0",
                        "TransactionAmount": "0",
                    }
                ],
            }
        )
        feed = provider.fetch_latest_daily_price(market="all")
        self.assertIsInstance(feed, DailyPriceFeed)
        rows = {r["stock_symbol"]: r for r in feed.get()}
        self.assertEqual(set(rows.keys()), {"2330", "6894"})
        self.assertEqual(rows["2330"]["trade_date"], datetime.date(2026, 11, 18))
        self.assertEqual(rows["2330"]["close_price"], 1050.0)
        self.assertEqual(rows["2330"]["volume"], 35000000.0)
        self.assertEqual(rows["2330"]["spread"], 15.0)
        self.assertIsNone(rows["6894"]["close_price"])
        self.assertIsNone(rows["6894"]["spread"])

    def test_fetch_latest_valuation_both_markets(self):
        from stockcat.feed.valuation_feed import ValuationFeed

        provider = self._make_provider(
            {
                "/exchangeReport/BWIBBU_ALL": [
                    {
                        "Date": "1151118",
                        "Code": "2330",
                        "Name": "台積電",
                        "PEratio": "22.83",
                        "DividendYield": "1.81",
                        "PBratio": "6.45",
                    }
                ],
                "/tpex_mainboard_peratio_analysis": [
                    {
                        "Date": "1151118",
                        "SecuritiesCompanyCode": "6894",
                        "CompanyName": "衛司特",
                        "PriceEarningRatio": "N/A",
                        "DividendPerShare": "5.0",
                        "YieldRatio": "3.25",
                        "PriceBookRatio": "2.10",
                    }
                ],
            }
        )
        feed = provider.fetch_latest_valuation(market="all")
        self.assertIsInstance(feed, ValuationFeed)
        rows = {r["stock_symbol"]: r for r in feed.get()}
        self.assertEqual(set(rows.keys()), {"2330", "6894"})
        self.assertEqual(rows["2330"]["trade_date"], datetime.date(2026, 11, 18))
        self.assertEqual(rows["2330"]["week_date"], datetime.date(2026, 11, 16))
        self.assertEqual(rows["2330"]["pe_ratio"], 22.83)
        self.assertEqual(rows["2330"]["pb_ratio"], 6.45)
        self.assertEqual(rows["2330"]["dividend_yield"], 1.81)
        self.assertIsNone(rows["6894"]["pe_ratio"])
        self.assertEqual(rows["6894"]["pb_ratio"], 2.10)
        self.assertEqual(rows["6894"]["dividend_yield"], 3.25)

    def test_fetch_latest_weekly_price(self):
        from stockcat.feed.weekly_price_feed import WeeklyPriceFeed

        provider = self._make_provider(
            {
                "/exchangeReport/STOCK_DAY_ALL": [
                    {
                        "Date": "1151118",
                        "Code": "2330",
                        "OpeningPrice": "1040.00",
                        "HighestPrice": "1055.00",
                        "LowestPrice": "1035.00",
                        "ClosingPrice": "1050.00",
                        "TradeVolume": "35,000,000",
                        "TradeValue": "36,750,000,000",
                        "Change": "+15.00",
                    }
                ]
            }
        )
        feed = provider.fetch_latest_weekly_price(market="twse")
        self.assertIsInstance(feed, WeeklyPriceFeed)
        self.assertEqual(len(feed.get()), 1)
        row = feed.get()[0]
        self.assertEqual(row["week_date"], datetime.date(2026, 11, 16))
        self.assertEqual(row["trade_date"], datetime.date(2026, 11, 18))
        self.assertEqual(row["close_price"], 1050.0)


if __name__ == "__main__":
    unittest.main()
