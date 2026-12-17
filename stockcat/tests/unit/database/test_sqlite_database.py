import datetime
import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import httpx

from stockcat.database.database import Database
from stockcat.database.database_error import NoEntryDatabaseError, NoTableDatabaseError
from stockcat.database.sqlite_database import ALL_TABLES, SqliteDatabase, parse_sqlite_path
from stockcat.feed.balance_sheet_feed import BalanceSheetFeed
from stockcat.feed.capital_increase_history_feed import CapitalIncreaseHistoryFeed
from stockcat.feed.cash_flow_feed import CashFlowFeed
from stockcat.feed.dividend_policy_feed import DividendPolicyFeed
from stockcat.feed.income_statement_feed import IncomeStatementFeed
from stockcat.feed.operating_revenue_feed import OperatingRevenueFeed
from stockcat.feed.stock_symbol_feed import StockSymbolFeed
from stockcat.pipeline.modern_sync import ModernSyncService
from stockcat.provider.finmind_provider import FinMindProvider
from stockcat.provider.http_client import HttpClient


class SqliteDatabaseTest(unittest.TestCase):
    def test_parse_sqlite_path_variants(self):
        self.assertEqual(parse_sqlite_path(":memory:"), ":memory:")
        self.assertEqual(parse_sqlite_path("sqlite:///:memory:"), ":memory:")
        self.assertEqual(parse_sqlite_path("sqlite:///./stockcat.db"), "./stockcat.db")
        self.assertEqual(parse_sqlite_path("sqlite:////tmp/stockcat.db"), "/tmp/stockcat.db")
        self.assertEqual(parse_sqlite_path("/tmp/direct.db"), "/tmp/direct.db")

    def test_schema_initializes_all_seven_tables(self):
        with SqliteDatabase(":memory:") as db:
            db.check_connection()
            for table in ALL_TABLES:
                db.check_table_existed(table)
            with self.assertRaises(NoTableDatabaseError):
                db.check_table_existed("nonexistent_table")

    def test_store_and_upsert_stock_symbols(self):
        with SqliteDatabase(":memory:") as db:
            feed_v1 = StockSymbolFeed(
                (
                    {
                        "release_date": datetime.date(2026, 12, 16),
                        "stock_symbol": "2330",
                        "stock_name": "台積電",
                        "isin_code": "TW0002330008",
                        "listing_date": datetime.date(1994, 9, 5),
                        "market_category": "上市",
                        "industry_category": "半導體業",
                        "cfi_code": "ESVUFR",
                    },
                    {
                        "release_date": datetime.date(2026, 12, 16),
                        "stock_symbol": "0050",
                        "stock_name": "元大台灣50",
                        "isin_code": "TW0000050004",
                        "listing_date": datetime.date(2003, 6, 30),
                        "market_category": "上市",
                        "industry_category": None,
                        "cfi_code": "CEOGEU",
                    },
                )
            )
            self.assertEqual(db.store(feed_v1), 2)

            # Upsert same (release_date, stock_symbol) with updated name — should not raise
            feed_v2 = StockSymbolFeed(
                (
                    {
                        "release_date": datetime.date(2026, 12, 16),
                        "stock_symbol": "2330",
                        "stock_name": "台灣積體電路",
                        "isin_code": "TW0002330008",
                        "listing_date": datetime.date(1994, 9, 5),
                        "market_category": "上市",
                        "industry_category": "半導體業",
                        "cfi_code": "ESVUFR",
                    },
                )
            )
            self.assertEqual(db.store(feed_v2), 1)

            symbols = db.get_stock_symbol_list()
            self.assertEqual(
                symbols,
                [{"stock_symbol": "2330", "listing_date": datetime.date(1994, 9, 5)}],
            )
            db.check_entry_existed(
                {"table": "stock_symbol", "market_category": "上市", "cfi_code": "ESVUFR"}
            )
            with self.assertRaises(NoEntryDatabaseError):
                db.check_entry_existed(
                    {"table": "stock_symbol", "market_category": "上櫃", "cfi_code": "ESVUFR"}
                )

    def test_store_upsert_and_query_all_eav_feeds(self):
        base_entry = {
            "release_date": datetime.date(2026, 11, 14),
            "stock_symbol": "2330",
            "stmt_date": datetime.date(2026, 9, 30),
            "account": "測試科目",
            "account_order": 1,
            "value": 100.0,
        }
        eav_feeds = [
            (BalanceSheetFeed, "balance_sheet"),
            (IncomeStatementFeed, "income_statement"),
            (CashFlowFeed, "cash_flow"),
            (OperatingRevenueFeed, "operating_revenue"),
            (DividendPolicyFeed, "dividend_policy"),
        ]
        with SqliteDatabase(":memory:") as db:
            for feed_cls, table in eav_feeds:
                self.assertEqual(db.store(feed_cls((base_entry,))), 1)
                # Restatement upsert with updated value
                restated = {**base_entry, "value": 250.5}
                self.assertEqual(db.store(feed_cls((restated,))), 1)

                rows = db.query_eav(table, stock_symbol="2330")
                self.assertEqual(len(rows), 1)
                self.assertEqual(rows[0]["value"], 250.5)
                self.assertEqual(rows[0]["stmt_date"], datetime.date(2026, 9, 30))

    def test_capital_increase_queries_independent_of_stock_symbol_table(self):
        with SqliteDatabase(":memory:") as db:
            cap_feed = CapitalIncreaseHistoryFeed(
                (
                    {
                        "release_date": datetime.date(2026, 5, 1),
                        "stock_symbol": "2540",
                        "stmt_date": datetime.date(2025, 10, 6),
                        "account": "現金增資",
                        "account_order": 1,
                        "value": 1000.0,
                    },
                    {
                        "release_date": datetime.date(2026, 5, 1),
                        "stock_symbol": "2540",
                        "stmt_date": datetime.date(2025, 10, 6),
                        "account": "盈餘轉增資",
                        "account_order": 2,
                        "value": 3.0,
                    },
                    {
                        "release_date": datetime.date(2026, 5, 1),
                        "stock_symbol": "2540",
                        "stmt_date": datetime.date(2025, 10, 6),
                        "account": "公積及其他",
                        "account_order": 3,
                        "value": 1.0,
                    },
                )
            )
            db.store(cap_feed)
            self.assertEqual(
                db.get_capital_increase_by_cash("2540"),
                [("2540", datetime.date(2025, 10, 6), 1000.0)],
            )
            self.assertEqual(
                db.get_capital_increase_by_earnings("2540"),
                [("2540", datetime.date(2025, 10, 6), 3.0)],
            )
            self.assertEqual(
                db.get_capital_increase_by_surplus("2540"),
                [("2540", datetime.date(2025, 10, 6), 1.0)],
            )

    def test_file_backed_sqlite_persistence_and_modern_sync_roundtrip(self):
        def handler(request: httpx.Request) -> httpx.Response:
            return httpx.Response(
                200,
                json={
                    "status": 200,
                    "msg": "success",
                    "data": [
                        {
                            "date": "2026-11-01",
                            "stock_id": "2330",
                            "revenue": 586890319000,
                            "revenue_month": 10,
                            "revenue_year": 2026,
                            "create_time": "2026-11-10",
                        }
                    ],
                },
            )

        with tempfile.TemporaryDirectory() as tmpdir:
            db_file = Path(tmpdir) / "nested" / "stockcat.db"
            db_url = f"sqlite:///{db_file}"

            client = HttpClient(transport=httpx.MockTransport(handler))
            with ModernSyncService(
                finmind_provider=FinMindProvider(api_token="", http_client=client),
                database_url=db_url,
            ) as service:
                service.sync(
                    "operating_revenue",
                    symbols=["2330"],
                    start_date="2026-01-01",
                    store=True,
                )

            self.assertTrue(db_file.is_file())
            with SqliteDatabase(db_url) as reopened:
                rows = reopened.query_eav("operating_revenue", stock_symbol="2330")
                self.assertEqual(len(rows), 1)
                self.assertEqual(rows[0]["value"], 586890319000.0)
                self.assertEqual(rows[0]["stmt_date"], datetime.date(2026, 10, 31))

    def test_database_wrapper_defaults_to_sqlite_and_honors_env(self):
        with tempfile.TemporaryDirectory() as tmpdir:
            db_url = f"sqlite:///{Path(tmpdir) / 'env.db'}"
            with patch.dict(os.environ, {"DATABASE_URL": db_url}):
                with Database() as db:
                    self.assertIsInstance(db.impl, SqliteDatabase)
                    db.impl.check_connection()

    def test_store_upsert_and_query_daily_price_and_valuation(self):
        from stockcat.feed.daily_price_feed import DailyPriceFeed
        from stockcat.feed.valuation_feed import ValuationFeed
        from stockcat.feed.weekly_price_feed import WeeklyPriceFeed

        with SqliteDatabase(":memory:") as db:
            self.assertEqual(len(ALL_TABLES), 10)
            db.store(
                DailyPriceFeed(
                    (
                        {
                            "trade_date": datetime.date(2026, 11, 17),
                            "stock_symbol": "2330",
                            "open_price": 1020.0,
                            "high_price": 1040.0,
                            "low_price": 1015.0,
                            "close_price": 1035.0,
                            "volume": 30000000,
                            "turnover": 31000000000.0,
                            "spread": 5.0,
                        },
                        {
                            "trade_date": datetime.date(2026, 11, 18),
                            "stock_symbol": "2330",
                            "open_price": 1040.0,
                            "high_price": 1055.0,
                            "low_price": 1035.0,
                            "close_price": 1050.0,
                            "volume": 35000000,
                            "turnover": 36750000000.0,
                            "spread": 15.0,
                        },
                    )
                )
            )
            # Upsert same (trade_date, stock_symbol) with revised close
            db.store(
                DailyPriceFeed(
                    (
                        {
                            "trade_date": datetime.date(2026, 11, 18),
                            "stock_symbol": "2330",
                            "open_price": 1040.0,
                            "high_price": 1060.0,
                            "low_price": 1035.0,
                            "close_price": 1055.0,
                            "volume": 35500000,
                            "turnover": 37000000000.0,
                            "spread": 20.0,
                        },
                    )
                )
            )
            prices = db.query_daily_price("2330")
            self.assertEqual(len(prices), 2)
            self.assertEqual(prices[0]["trade_date"], datetime.date(2026, 11, 18))
            self.assertEqual(prices[0]["close_price"], 1055.0)
            self.assertEqual(len(db.query_daily_price("2330", limit=1)), 1)
            self.assertEqual(db.get_latest_stmt_date("daily_price", "2330"), datetime.date(2026, 11, 18))
            self.assertEqual(db.get_latest_stmt_dates("daily_price"), {"2330": datetime.date(2026, 11, 18)})

            # Weekly price: mid-week Wed bar upserted by Fri bar in the same ISO week (2026-11-16)
            db.store(
                WeeklyPriceFeed(
                    (
                        {
                            "week_date": datetime.date(2026, 11, 16),
                            "trade_date": datetime.date(2026, 11, 18),
                            "stock_symbol": "2330",
                            "open_price": 1020.0,
                            "high_price": 1055.0,
                            "low_price": 1015.0,
                            "close_price": 1050.0,
                            "volume": 65000000,
                            "turnover": 67750000000.0,
                            "spread": 20.0,
                        },
                    )
                )
            )
            db.store(
                WeeklyPriceFeed(
                    (
                        {
                            "trade_date": datetime.date(2026, 11, 20),
                            "stock_symbol": "2330",
                            "open_price": 1020.0,
                            "high_price": 1070.0,
                            "low_price": 1015.0,
                            "close_price": 1065.0,
                            "volume": 110000000,
                            "turnover": 115000000000.0,
                            "spread": 35.0,
                        },
                    )
                )
            )
            weekly = db.query_weekly_price("2330")
            self.assertEqual(len(weekly), 1)
            self.assertEqual(weekly[0]["week_date"], datetime.date(2026, 11, 16))
            self.assertEqual(weekly[0]["trade_date"], datetime.date(2026, 11, 20))
            self.assertEqual(weekly[0]["close_price"], 1065.0)
            self.assertEqual(db.get_latest_stmt_date("weekly_price", "2330"), datetime.date(2026, 11, 20))

            # Weekly valuation: Wed -> Fri updates same week; older Tue must NOT overwrite Fri
            db.store(
                ValuationFeed(
                    (
                        {
                            "trade_date": datetime.date(2026, 11, 18),
                            "stock_symbol": "2330",
                            "pe_ratio": 22.83,
                            "pb_ratio": 6.45,
                            "dividend_yield": 1.81,
                        },
                    )
                )
            )
            db.store(
                ValuationFeed(
                    (
                        {
                            "trade_date": datetime.date(2026, 11, 20),
                            "stock_symbol": "2330",
                            "pe_ratio": 23.10,
                            "pb_ratio": 6.50,
                            "dividend_yield": 1.80,
                        },
                    )
                )
            )
            db.store(
                ValuationFeed(
                    (
                        {
                            "trade_date": datetime.date(2026, 11, 17),
                            "stock_symbol": "2330",
                            "pe_ratio": 20.00,
                            "pb_ratio": 5.90,
                            "dividend_yield": 2.00,
                        },
                    )
                )
            )
            vals = db.query_valuation("2330")
            self.assertEqual(len(vals), 1)
            self.assertEqual(vals[0]["week_date"], datetime.date(2026, 11, 16))
            self.assertEqual(vals[0]["trade_date"], datetime.date(2026, 11, 20))
            self.assertEqual(vals[0]["pe_ratio"], 23.10)
            self.assertEqual(db.get_latest_stmt_date("valuation", "2330"), datetime.date(2026, 11, 20))
            self.assertEqual(db.get_latest_stmt_dates("valuation"), {"2330": datetime.date(2026, 11, 20)})


if __name__ == "__main__":
    unittest.main()
