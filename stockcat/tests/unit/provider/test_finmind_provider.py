import datetime
import unittest

import httpx

from stockcat.feed.balance_sheet_feed import BalanceSheetFeed
from stockcat.feed.capital_increase_history_feed import CapitalIncreaseHistoryFeed
from stockcat.feed.cash_flow_feed import CashFlowFeed
from stockcat.feed.dividend_policy_feed import DividendPolicyFeed
from stockcat.feed.income_statement_feed import IncomeStatementFeed
from stockcat.feed.operating_revenue_feed import OperatingRevenueFeed
from stockcat.feed.stock_symbol_feed import StockSymbolFeed
from stockcat.provider.base import ApiResponseError, RateLimitError
from stockcat.provider.finmind_provider import FinMindProvider
from stockcat.provider.http_client import HttpClient


class FinMindProviderTest(unittest.TestCase):
    def _make_provider(self, responses_by_dataset: dict, *, api_token: str = "test-token"):
        captured_headers: list[dict] = []

        def handler(request: httpx.Request) -> httpx.Response:
            captured_headers.append(dict(request.headers))
            dataset = request.url.params.get("dataset")
            payload = responses_by_dataset[dataset]
            return httpx.Response(200, json=payload)

        client = HttpClient(transport=httpx.MockTransport(handler))
        provider = FinMindProvider(api_token=api_token, http_client=client)
        return provider, captured_headers

    def test_fetch_stock_symbols_deduplicates_graduated_emerging_stocks(self):
        provider, headers = self._make_provider(
            {
                "TaiwanStockInfo": {
                    "status": 200,
                    "msg": "success",
                    "data": [
                        {
                            "stock_id": "6894",
                            "stock_name": "衛司特",
                            "industry_category": "綠能環保",
                            "type": "emerging",
                            "date": "2023-11-28",
                        },
                        {
                            "stock_id": "6894",
                            "stock_name": "衛司特",
                            "industry_category": "綠能環保",
                            "type": "tpex",
                            "date": "2026-12-16",
                        },
                        {
                            "stock_id": "2330",
                            "stock_name": "台積電",
                            "industry_category": "半導體業",
                            "type": "twse",
                            "date": "2026-12-16",
                        },
                        {
                            "stock_id": "9999",
                            "stock_name": "興櫃測試",
                            "industry_category": "其他",
                            "type": "emerging",
                            "date": "2026-12-16",
                        },
                    ],
                }
            }
        )
        feed = provider.fetch_stock_symbols(release_date=datetime.date(2026, 12, 17))
        self.assertIsInstance(feed, StockSymbolFeed)
        self.assertEqual(headers[0].get("authorization"), "Bearer test-token")

        rows = {r["stock_symbol"]: r for r in feed.get()}
        self.assertEqual(set(rows.keys()), {"2330", "6894"})
        self.assertEqual(rows["6894"]["market_category"], "上櫃")
        self.assertEqual(rows["2330"]["market_category"], "上市")

    def test_fetch_operating_revenue(self):
        provider, _ = self._make_provider(
            {
                "TaiwanStockMonthRevenue": {
                    "status": 200,
                    "msg": "success",
                    "data": [
                        {
                            "date": "2026-11-01",
                            "stock_id": "2330",
                            "country": "Taiwan",
                            "revenue": 586890319000,
                            "revenue_month": 10,
                            "revenue_year": 2026,
                            "create_time": "2026-11-10",
                        }
                    ],
                }
            }
        )
        feed = provider.fetch_operating_revenue("2330", "2026-01-01")
        self.assertIsInstance(feed, OperatingRevenueFeed)
        self.assertEqual(len(feed.get()), 1)
        row = feed.get()[0]
        self.assertEqual(row["stock_symbol"], "2330")
        self.assertEqual(row["stmt_date"], datetime.date(2026, 10, 31))
        self.assertEqual(row["release_date"], datetime.date(2026, 11, 10))
        self.assertEqual(row["account"], "當月營收")
        self.assertEqual(row["value"], 586890319000.0)

    def test_fetch_balance_sheet_excludes_percentage_rows(self):
        provider, _ = self._make_provider(
            {
                "TaiwanStockBalanceSheet": {
                    "status": 200,
                    "msg": "success",
                    "data": [
                        {
                            "date": "2026-09-30",
                            "stock_id": "2330",
                            "type": "TotalAssets",
                            "value": 6000000000000,
                            "origin_name": "資產總計",
                        },
                        {
                            "date": "2026-09-30",
                            "stock_id": "2330",
                            "type": "TotalAssets_per",
                            "value": 100.0,
                            "origin_name": "資產總計",
                        },
                        {
                            "date": "2026-09-30",
                            "stock_id": "2330",
                            "type": "AccountsPayable",
                            "value": 50000000000,
                            "origin_name": "應付帳款",
                        },
                    ],
                }
            }
        )
        feed = provider.fetch_balance_sheet(
            "2330", "2026-01-01", release_date=datetime.date(2026, 11, 14)
        )
        self.assertIsInstance(feed, BalanceSheetFeed)
        rows = feed.get()
        self.assertEqual(len(rows), 2)
        self.assertEqual([r["account"] for r in rows], ["資產總計", "應付帳款"])
        self.assertEqual([r["account_order"] for r in rows], [1, 2])
        self.assertEqual(rows[0]["value"], 6000000000000.0)

    def test_fetch_income_statement_and_cash_flow(self):
        provider, _ = self._make_provider(
            {
                "TaiwanStockFinancialStatements": {
                    "status": 200,
                    "msg": "success",
                    "data": [
                        {
                            "date": "2026-09-30",
                            "stock_id": "2330",
                            "type": "EPS",
                            "value": 15.25,
                            "origin_name": "基本每股盈餘（元）",
                        }
                    ],
                },
                "TaiwanStockCashFlowsStatement": {
                    "status": 200,
                    "msg": "success",
                    "data": [
                        {
                            "date": "2026-09-30",
                            "stock_id": "2330",
                            "type": "CashFlowsFromOperatingActivities",
                            "value": 1200000000000,
                            "origin_name": "營業活動之淨現金流入（流出）",
                        }
                    ],
                },
            }
        )
        inc_feed = provider.fetch_income_statement("2330", "2026-01-01")
        cf_feed = provider.fetch_cash_flow("2330", "2026-01-01")

        self.assertIsInstance(inc_feed, IncomeStatementFeed)
        self.assertIsInstance(cf_feed, CashFlowFeed)
        self.assertEqual(inc_feed.get()[0]["value"], 15.25)
        self.assertEqual(cf_feed.get()[0]["account"], "營業活動之淨現金流入（流出）")

    def test_fetch_dividend_policy_and_capital_increase(self):
        provider, _ = self._make_provider(
            {
                "TaiwanStockDividend": {
                    "status": 200,
                    "msg": "success",
                    "data": [
                        {
                            "date": "2025-10-06",
                            "stock_id": "2540",
                            "year": "113年",
                            "StockEarningsDistribution": 3.0,
                            "StockStatutorySurplus": 1.0,
                            "RatioOfEmployeeStockDividend": 0.0,
                            "CashEarningsDistribution": 0.4,
                            "CashStatutorySurplus": 0.6,
                            "TotalNumberOfCashCapitalIncrease": 0.0,
                            "AnnouncementDate": "2025-09-12",
                        },
                        {
                            "date": "2025-12-18",
                            "stock_id": "2540",
                            "year": "114年第2季",
                            "StockEarningsDistribution": 0.0,
                            "StockStatutorySurplus": 0.0,
                            "RatioOfEmployeeStockDividend": 0.0,
                            "CashEarningsDistribution": 2.5,
                            "CashStatutorySurplus": 0.0,
                            "TotalNumberOfCashCapitalIncrease": 0.0,
                            "AnnouncementDate": "2025-11-10",
                        },
                    ],
                }
            }
        )
        div_feed = provider.fetch_dividend_policy("2540", "2025-01-01")
        self.assertIsInstance(div_feed, DividendPolicyFeed)
        # 2 dividend events x 4 accounts = 8 rows
        self.assertEqual(len(div_feed.get()), 8)
        first_event = {r["account"]: r["value"] for r in div_feed.get()[:4]}
        self.assertEqual(first_event["現金股利"], 1.0)
        self.assertEqual(first_event["盈餘配股"], 3.0)
        self.assertEqual(first_event["公積配股"], 1.0)
        self.assertEqual(div_feed.get()[0]["release_date"], datetime.date(2025, 9, 12))

        cap_feed = provider.fetch_capital_increase_history("2540", "2025-01-01")
        self.assertIsInstance(cap_feed, CapitalIncreaseHistoryFeed)
        # Only the first event had stock/cash capital increase > 0
        self.assertEqual(len(cap_feed.get()), 3)
        cap_map = {r["account"]: r["value"] for r in cap_feed.get()}
        self.assertEqual(cap_map, {"現金增資": 0.0, "盈餘轉增資": 3.0, "公積及其他": 1.0})

    def test_finmind_error_statuses(self):
        provider_402, _ = self._make_provider(
            {"TaiwanStockInfo": {"status": 402, "msg": "Upper limit"}}
        )
        with self.assertRaises(RateLimitError):
            provider_402.query_dataset("TaiwanStockInfo")

        provider_400, _ = self._make_provider(
            {"TaiwanStockInfo": {"status": 400, "msg": "bad request"}}
        )
        with self.assertRaises(ApiResponseError):
            provider_400.query_dataset("TaiwanStockInfo")

    def test_fetch_daily_price_and_valuation(self):
        from stockcat.feed.daily_price_feed import DailyPriceFeed
        from stockcat.feed.valuation_feed import ValuationFeed

        provider, _ = self._make_provider(
            {
                "TaiwanStockPrice": {
                    "status": 200,
                    "msg": "success",
                    "data": [
                        {
                            "date": "2026-11-18",
                            "stock_id": "2330",
                            "Trading_Volume": 35000000,
                            "Trading_money": 36750000000,
                            "open": 1040.0,
                            "max": 1055.0,
                            "min": 1035.0,
                            "close": 1050.0,
                            "spread": 15.0,
                            "Trading_turnover": 42000,
                        }
                    ],
                },
                "TaiwanStockPER": {
                    "status": 200,
                    "msg": "success",
                    "data": [
                        {
                            "date": "2026-11-18",
                            "stock_id": "2330",
                            "dividend_yield": 1.81,
                            "PER": 22.83,
                            "PBR": 6.45,
                        }
                    ],
                },
            }
        )
        price_feed = provider.fetch_daily_price("2330", "2026-11-01")
        self.assertIsInstance(price_feed, DailyPriceFeed)
        self.assertEqual(len(price_feed.get()), 1)
        p = price_feed.get()[0]
        self.assertEqual(p["trade_date"], datetime.date(2026, 11, 18))
        self.assertEqual(p["stock_symbol"], "2330")
        self.assertEqual(p["open_price"], 1040.0)
        self.assertEqual(p["high_price"], 1055.0)
        self.assertEqual(p["low_price"], 1035.0)
        self.assertEqual(p["close_price"], 1050.0)
        self.assertEqual(p["volume"], 35000000.0)
        self.assertEqual(p["turnover"], 36750000000.0)
        self.assertEqual(p["spread"], 15.0)

        val_feed = provider.fetch_valuation("2330", "2026-11-01")
        self.assertIsInstance(val_feed, ValuationFeed)
        self.assertEqual(len(val_feed.get()), 1)
        v = val_feed.get()[0]
        self.assertEqual(v["week_date"], datetime.date(2026, 11, 16))
        self.assertEqual(v["trade_date"], datetime.date(2026, 11, 18))
        self.assertEqual(v["stock_symbol"], "2330")
        self.assertEqual(v["pe_ratio"], 22.83)
        self.assertEqual(v["pb_ratio"], 6.45)
        self.assertEqual(v["dividend_yield"], 1.81)

    def test_fetch_weekly_price_and_weekly_valuation_aggregation(self):
        from stockcat.feed.valuation_feed import ValuationFeed
        from stockcat.feed.weekly_price_feed import WeeklyPriceFeed

        # Week of 2026-11-16 (Mon): Mon 11-16, Wed 11-18, Thu 11-19 (halted close=0), Fri 11-20
        provider, _ = self._make_provider(
            {
                "TaiwanStockPrice": {
                    "status": 200,
                    "msg": "success",
                    "data": [
                        {
                            "date": "2026-11-16",
                            "stock_id": "2330",
                            "open": 1000.0,
                            "max": 1030.0,
                            "min": 995.0,
                            "close": 1020.0,
                            "Trading_Volume": 10000,
                            "Trading_money": 10200000,
                            "spread": 10.0,
                        },
                        {
                            "date": "2026-11-18",
                            "stock_id": "2330",
                            "open": 1025.0,
                            "max": 1060.0,
                            "min": 1015.0,
                            "close": 1050.0,
                            "Trading_Volume": 20000,
                            "Trading_money": 21000000,
                            "spread": 30.0,
                        },
                        {
                            "date": "2026-11-19",
                            "stock_id": "2330",
                            "open": 0.0,
                            "max": 0.0,
                            "min": 0.0,
                            "close": 0.0,
                            "Trading_Volume": 0,
                            "Trading_money": 0,
                            "spread": 0.0,
                        },
                        {
                            "date": "2026-11-20",
                            "stock_id": "2330",
                            "open": 1045.0,
                            "max": 1055.0,
                            "min": 1035.0,
                            "close": 1040.0,
                            "Trading_Volume": 15000,
                            "Trading_money": 15600000,
                            "spread": -10.0,
                        },
                    ],
                },
                "TaiwanStockPER": {
                    "status": 200,
                    "msg": "success",
                    "data": [
                        {
                            "date": "2026-11-16",
                            "stock_id": "2330",
                            "PER": 21.5,
                            "PBR": 6.1,
                            "dividend_yield": 1.9,
                        },
                        {
                            "date": "2026-11-20",
                            "stock_id": "2330",
                            "PER": 22.1,
                            "PBR": 6.3,
                            "dividend_yield": 1.85,
                        },
                    ],
                },
            }
        )
        weekly = provider.fetch_weekly_price("2330", "2026-11-16")
        self.assertIsInstance(weekly, WeeklyPriceFeed)
        self.assertEqual(len(weekly.get()), 1)
        bar = weekly.get()[0]
        self.assertEqual(bar["week_date"], datetime.date(2026, 11, 16))
        self.assertEqual(bar["trade_date"], datetime.date(2026, 11, 20))
        self.assertEqual(bar["open_price"], 1000.0)
        self.assertEqual(bar["high_price"], 1060.0)
        self.assertEqual(bar["low_price"], 995.0)
        self.assertEqual(bar["close_price"], 1040.0)
        self.assertEqual(bar["volume"], 45000.0)
        self.assertEqual(bar["turnover"], 46800000.0)
        self.assertEqual(bar["spread"], 30.0)

        val = provider.fetch_valuation("2330", "2026-11-16")
        self.assertIsInstance(val, ValuationFeed)
        self.assertEqual(len(val.get()), 1)
        v = val.get()[0]
        self.assertEqual(v["week_date"], datetime.date(2026, 11, 16))
        self.assertEqual(v["trade_date"], datetime.date(2026, 11, 20))
        self.assertEqual(v["pe_ratio"], 22.1)


if __name__ == "__main__":
    unittest.main()
