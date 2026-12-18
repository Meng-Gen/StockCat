import datetime
import io
import json
import tempfile
import unittest
from contextlib import redirect_stdout
from pathlib import Path

from stockcat import cli
from stockcat.analyzer.fundamental_analyzer import (
    FundamentalAnalyzer,
    format_screen_results,
    format_stock_report,
)
from stockcat.database.database import Database
from stockcat.feed.balance_sheet_feed import BalanceSheetFeed
from stockcat.feed.cash_flow_feed import CashFlowFeed
from stockcat.feed.dividend_policy_feed import DividendPolicyFeed
from stockcat.feed.income_statement_feed import IncomeStatementFeed
from stockcat.feed.operating_revenue_feed import OperatingRevenueFeed
from stockcat.feed.stock_symbol_feed import StockSymbolFeed


def _seed_sample_db(db: Database) -> None:
    db.store(
        StockSymbolFeed(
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
                    "stock_symbol": "9999",
                    "stock_name": "低毛利股",
                    "isin_code": "TW0009999000",
                    "listing_date": datetime.date(2010, 1, 1),
                    "market_category": "上櫃",
                    "industry_category": "其他",
                    "cfi_code": "ESVUFR",
                },
            )
        )
    )

    # Monthly revenue for 2330 (Jan-Mar 2025 & Jan-Mar 2026, plus a restated Mar 2026 row)
    rev_entries = [
        (datetime.date(2025, 2, 10), datetime.date(2025, 1, 31), 200e9),
        (datetime.date(2025, 3, 10), datetime.date(2025, 2, 28), 200e9),
        (datetime.date(2025, 4, 10), datetime.date(2025, 3, 31), 200e9),
        (datetime.date(2026, 2, 10), datetime.date(2026, 1, 31), 250e9),
        (datetime.date(2026, 3, 10), datetime.date(2026, 2, 28), 240e9),
        (datetime.date(2026, 4, 10), datetime.date(2026, 3, 31), 260e9),
        # Restatement with later release_date should win
        (datetime.date(2026, 4, 15), datetime.date(2026, 3, 31), 300e9),
    ]
    db.store(
        OperatingRevenueFeed(
            tuple(
                {
                    "release_date": rel,
                    "stock_symbol": "2330",
                    "stmt_date": dt,
                    "account": "當月營收",
                    "account_order": 1,
                    "value": val,
                }
                for rel, dt, val in rev_entries
            )
        )
    )
    # 9999 declining revenue YoY
    db.store(
        OperatingRevenueFeed(
            (
                {
                    "release_date": datetime.date(2025, 4, 10),
                    "stock_symbol": "9999",
                    "stmt_date": datetime.date(2025, 3, 31),
                    "account": "當月營收",
                    "account_order": 1,
                    "value": 100e8,
                },
                {
                    "release_date": datetime.date(2026, 4, 10),
                    "stock_symbol": "9999",
                    "stmt_date": datetime.date(2026, 3, 31),
                    "account": "當月營收",
                    "account_order": 1,
                    "value": 80e8,
                },
            )
        )
    )

    # 4 single quarters of Income Statement for 2330 (Q4 2025..Q3 2026)
    q_dates = [
        datetime.date(2025, 12, 31),
        datetime.date(2026, 3, 31),
        datetime.date(2026, 6, 30),
        datetime.date(2026, 9, 30),
    ]
    inc_rows = []
    for dt in q_dates:
        for order, (acct, val) in enumerate(
            [
                ("營業收入合計", 800e9),
                ("營業毛利（毛損）淨額", 440e9),  # 55% GM
                ("營業利益（損失）", 360e9),       # 45% OPM
                ("本期淨利（淨損）", 300e9),       # 37.5% NM; TTM = 1200e9
                ("基本每股盈餘（元）", 11.5),       # TTM = 46.0
            ],
            start=1,
        ):
            inc_rows.append(
                {
                    "release_date": datetime.date(2026, 11, 14),
                    "stock_symbol": "2330",
                    "stmt_date": dt,
                    "account": acct,
                    "account_order": order,
                    "value": val,
                }
            )
    # 9999 low margin
    for dt in q_dates:
        for order, (acct, val) in enumerate(
            [
                ("營業收入合計", 100e8),
                ("營業毛利（毛損）淨額", 10e8),  # 10% GM
                ("營業利益（損失）", 2e8),        # 2% OPM
                ("本期淨利（淨損）", 1e8),        # TTM = 4e8
                ("基本每股盈餘（元）", 0.2),
            ],
            start=1,
        ):
            inc_rows.append(
                {
                    "release_date": datetime.date(2026, 11, 14),
                    "stock_symbol": "9999",
                    "stmt_date": dt,
                    "account": acct,
                    "account_order": order,
                    "value": val,
                }
            )
    db.store(IncomeStatementFeed(tuple(inc_rows)))

    # Balance sheets (Q3 2026)
    db.store(
        BalanceSheetFeed(
            (
                {
                    "release_date": datetime.date(2026, 11, 14),
                    "stock_symbol": "2330",
                    "stmt_date": datetime.date(2026, 9, 30),
                    "account": "資產總計",
                    "account_order": 1,
                    "value": 6000e9,
                },
                {
                    "release_date": datetime.date(2026, 11, 14),
                    "stock_symbol": "2330",
                    "stmt_date": datetime.date(2026, 9, 30),
                    "account": "負債總計",
                    "account_order": 2,
                    "value": 2000e9,  # 33.33% debt ratio
                },
                {
                    "release_date": datetime.date(2026, 11, 14),
                    "stock_symbol": "2330",
                    "stmt_date": datetime.date(2026, 9, 30),
                    "account": "權益總計",
                    "account_order": 3,
                    "value": 4000e9,  # ROE = 1200 / 4000 = 30%
                },
                {
                    "release_date": datetime.date(2026, 11, 14),
                    "stock_symbol": "2330",
                    "stmt_date": datetime.date(2026, 9, 30),
                    "account": "流動資產合計",
                    "account_order": 4,
                    "value": 2500e9,
                },
                {
                    "release_date": datetime.date(2026, 11, 14),
                    "stock_symbol": "2330",
                    "stmt_date": datetime.date(2026, 9, 30),
                    "account": "流動負債合計",
                    "account_order": 5,
                    "value": 1000e9,  # current ratio = 2.5
                },
                {
                    "release_date": datetime.date(2026, 11, 14),
                    "stock_symbol": "9999",
                    "stmt_date": datetime.date(2026, 9, 30),
                    "account": "資產總計",
                    "account_order": 1,
                    "value": 500e8,
                },
                {
                    "release_date": datetime.date(2026, 11, 14),
                    "stock_symbol": "9999",
                    "stmt_date": datetime.date(2026, 9, 30),
                    "account": "負債總計",
                    "account_order": 2,
                    "value": 400e8,  # 80% debt ratio
                },
                {
                    "release_date": datetime.date(2026, 11, 14),
                    "stock_symbol": "9999",
                    "stmt_date": datetime.date(2026, 9, 30),
                    "account": "權益總計",
                    "account_order": 3,
                    "value": 100e8,  # ROE = 4 / 100 = 4%
                },
            )
        )
    )

    # Cash Flow (Q3 2026 YTD)
    db.store(
        CashFlowFeed(
            (
                {
                    "release_date": datetime.date(2026, 11, 14),
                    "stock_symbol": "2330",
                    "stmt_date": datetime.date(2026, 9, 30),
                    "account": "營業活動之淨現金流入（流出）",
                    "account_order": 1,
                    "value": 1200e9,
                },
                {
                    "release_date": datetime.date(2026, 11, 14),
                    "stock_symbol": "2330",
                    "stmt_date": datetime.date(2026, 9, 30),
                    "account": "取得不動產、廠房及設備",
                    "account_order": 2,
                    "value": -600e9,  # FCF = 1200 - 600 = 600e9
                },
                {
                    "release_date": datetime.date(2026, 11, 14),
                    "stock_symbol": "9999",
                    "stmt_date": datetime.date(2026, 9, 30),
                    "account": "營業活動之淨現金流入（流出）",
                    "account_order": 1,
                    "value": 5e8,
                },
                {
                    "release_date": datetime.date(2026, 11, 14),
                    "stock_symbol": "9999",
                    "stmt_date": datetime.date(2026, 9, 30),
                    "account": "取得不動產、廠房及設備",
                    "account_order": 2,
                    "value": -15e8,  # FCF = -10e8
                },
            )
        )
    )

    # Quarterly dividends for 2330 across 2024 & 2025 (2-year streak)
    div_rows = []
    for dt, cash in [
        (datetime.date(2024, 3, 18), 3.5),
        (datetime.date(2024, 6, 13), 3.5),
        (datetime.date(2024, 9, 12), 4.0),
        (datetime.date(2024, 12, 12), 4.0),
        (datetime.date(2025, 3, 18), 4.5),
        (datetime.date(2025, 6, 12), 4.5),
        (datetime.date(2025, 9, 16), 5.0),
        (datetime.date(2025, 12, 11), 5.0),
    ]:
        div_rows.append(
            {
                "release_date": dt,
                "stock_symbol": "2330",
                "stmt_date": dt,
                "account": "現金股利",
                "account_order": 1,
                "value": cash,
            }
        )
    db.store(DividendPolicyFeed(tuple(div_rows)))


class FundamentalAnalyzerTest(unittest.TestCase):
    def test_full_stock_report_calculations(self):
        with Database("sqlite:///:memory:") as db:
            _seed_sample_db(db)
            analyzer = FundamentalAnalyzer(database=db)
            report = analyzer.build_report("2330")

            self.assertEqual(report.stock_name, "台積電")
            self.assertEqual(report.market_category, "上市")

            # Revenue (restated Mar 2026 = 300e9 vs Feb 240e9 (+25% MoM), Mar 2025 200e9 (+50% YoY))
            # YTD 2026 = 250 + 240 + 300 = 790 vs YTD 2025 = 600 -> +31.67%
            self.assertEqual(report.revenue.latest_revenue, 300e9)
            self.assertEqual(report.revenue.mom_pct, 25.0)
            self.assertEqual(report.revenue.yoy_pct, 50.0)
            self.assertEqual(report.revenue.ytd_yoy_pct, 31.67)

            # Profitability & Balance Sheet
            self.assertEqual(report.financials.gross_margin_pct, 55.0)
            self.assertEqual(report.financials.operating_margin_pct, 45.0)
            self.assertEqual(report.financials.net_margin_pct, 37.5)
            self.assertEqual(report.financials.ttm_eps, 46.0)
            self.assertEqual(report.financials.roe_pct, 30.0)
            self.assertEqual(report.financials.roa_pct, 20.0)
            self.assertEqual(report.financials.debt_ratio_pct, 33.33)
            self.assertEqual(report.financials.debt_to_equity_pct, 50.0)
            self.assertEqual(report.financials.current_ratio, 2.5)

            # Cash Flow (Q3 YTD OCF 1200e9 / 3 quarters 2026 NI 900e9 = 1.33; FCF = 600e9)
            self.assertEqual(report.cash_flow.free_cash_flow, 600e9)
            self.assertEqual(report.cash_flow.ocf_to_net_income, 1.33)

            # Dividends (2025 total = 4.5 + 4.5 + 5.0 + 5.0 = 19.0; 2-year streak)
            self.assertEqual(report.dividends.latest_year, 2025)
            self.assertEqual(report.dividends.latest_cash_dividend, 19.0)
            self.assertEqual(report.dividends.consecutive_cash_years, 2)

            rendered = format_stock_report(report)
            self.assertIn("2330 台積電", rendered)
            self.assertIn("ROE 30.00%", rendered)

    def test_screen_filters_and_sorting(self):
        with Database("sqlite:///:memory:") as db:
            _seed_sample_db(db)
            analyzer = FundamentalAnalyzer(database=db)

            all_ranked = analyzer.screen(sort_by="roe_pct", descending=True)
            self.assertEqual([r.stock_symbol for r in all_ranked], ["2330", "9999"])

            filtered = analyzer.screen(
                min_revenue_yoy=20.0,
                min_gross_margin=40.0,
                min_roe=20.0,
                max_debt_ratio=50.0,
                min_cash_dividend=10.0,
                positive_fcf=True,
            )
            self.assertEqual([r.stock_symbol for r in filtered], ["2330"])

            table = format_screen_results(filtered)
            self.assertIn("2330", table)
            self.assertIn("30.00", table)

    def test_cli_report_and_screen_end_to_end(self):
        with tempfile.TemporaryDirectory() as tmpdir:
            db_url = f"sqlite:///{Path(tmpdir) / 'phase5.db'}"
            with Database(db_url) as db:
                _seed_sample_db(db)

            buf_report = io.StringIO()
            with redirect_stdout(buf_report):
                rc = cli.main(["report", "--symbol", "2330", "--database", db_url, "--json"])
            self.assertEqual(rc, 0)
            parsed_report = json.loads(buf_report.getvalue())
            self.assertEqual(parsed_report["stock_symbol"], "2330")
            self.assertEqual(parsed_report["financials"]["roe_pct"], 30.0)

            buf_screen = io.StringIO()
            with redirect_stdout(buf_screen):
                rc = cli.main(
                    [
                        "screen",
                        "--database",
                        db_url,
                        "--min-roe",
                        "15",
                        "--positive-fcf",
                        "--sort-by",
                        "roe_pct",
                        "--json",
                    ]
                )
            self.assertEqual(rc, 0)
            parsed_screen = json.loads(buf_screen.getvalue())
            self.assertEqual(len(parsed_screen), 1)
            self.assertEqual(parsed_screen[0]["stock_symbol"], "2330")

    def test_market_valuation_ignores_zero_close_and_screens_by_pe_pb_yield(self):
        from stockcat.feed.daily_price_feed import DailyPriceFeed
        from stockcat.feed.valuation_feed import ValuationFeed

        with tempfile.TemporaryDirectory() as tmpdir:
            db_url = f"sqlite:///{Path(tmpdir) / 'phase7.db'}"
            with Database(db_url) as db:
                _seed_sample_db(db)
                db.store(
                    DailyPriceFeed(
                        (
                            # Older than 52w — should be excluded from 52w high/low
                            {
                                "trade_date": datetime.date(2025, 1, 10),
                                "stock_symbol": "2330",
                                "open_price": 500.0,
                                "high_price": 1500.0,
                                "low_price": 400.0,
                                "close_price": 500.0,
                                "volume": 10000,
                                "turnover": 5000000.0,
                                "spread": 0.0,
                            },
                            # 3M prior (~90d before 2026-11-18)
                            {
                                "trade_date": datetime.date(2026, 8, 18),
                                "stock_symbol": "2330",
                                "open_price": 790.0,
                                "high_price": 810.0,
                                "low_price": 780.0,
                                "close_price": 800.0,
                                "volume": 20000,
                                "turnover": 16000000.0,
                                "spread": 5.0,
                            },
                            # 1M prior (~30d before 2026-11-18)
                            {
                                "trade_date": datetime.date(2026, 10, 16),
                                "stock_symbol": "2330",
                                "open_price": 990.0,
                                "high_price": 1010.0,
                                "low_price": 980.0,
                                "close_price": 1000.0,
                                "volume": 25000,
                                "turnover": 25000000.0,
                                "spread": 10.0,
                            },
                            # Latest valid trade day
                            {
                                "trade_date": datetime.date(2026, 11, 18),
                                "stock_symbol": "2330",
                                "open_price": 1080.0,
                                "high_price": 1120.0,
                                "low_price": 1070.0,
                                "close_price": 1100.0,
                                "volume": 35000,
                                "turnover": 38500000.0,
                                "spread": 20.0,
                            },
                            # Suspended / zero-trade day after latest valid day — MUST be ignored
                            {
                                "trade_date": datetime.date(2026, 11, 19),
                                "stock_symbol": "2330",
                                "open_price": 0.0,
                                "high_price": 0.0,
                                "low_price": 0.0,
                                "close_price": 0.0,
                                "volume": 0,
                                "turnover": 0.0,
                                "spread": 0.0,
                            },
                            # 9999 price
                            {
                                "trade_date": datetime.date(2026, 11, 18),
                                "stock_symbol": "9999",
                                "open_price": 20.0,
                                "high_price": 21.0,
                                "low_price": 19.5,
                                "close_price": 20.0,
                                "volume": 1000,
                                "turnover": 20000.0,
                                "spread": -0.5,
                            },
                        )
                    )
                )
                db.store(
                    ValuationFeed(
                        (
                            {
                                "trade_date": datetime.date(2026, 11, 18),
                                "stock_symbol": "2330",
                                "pe_ratio": 14.5,
                                "pb_ratio": 3.2,
                                "dividend_yield": 4.2,
                            },
                            # 9999 has P/E = 0.0 (loss-making) — should NOT pass max_pe=15
                            {
                                "trade_date": datetime.date(2026, 11, 18),
                                "stock_symbol": "9999",
                                "pe_ratio": 0.0,
                                "pb_ratio": 0.9,
                                "dividend_yield": 1.0,
                            },
                        )
                    )
                )

                analyzer = FundamentalAnalyzer(database=db)
                report = analyzer.build_report("2330")
                self.assertEqual(report.market.latest_trade_date, datetime.date(2026, 11, 18))
                self.assertEqual(report.market.close_price, 1100.0)
                self.assertEqual(report.market.spread, 20.0)
                self.assertEqual(report.market.pe_ratio, 14.5)
                self.assertEqual(report.market.pb_ratio, 3.2)
                self.assertEqual(report.market.dividend_yield_pct, 4.2)
                self.assertEqual(report.market.high_52w, 1120.0)
                self.assertEqual(report.market.low_52w, 780.0)
                self.assertEqual(report.market.return_1m_pct, 10.0)
                self.assertEqual(report.market.return_3m_pct, 37.5)

                rendered = format_stock_report(report)
                self.assertIn("Market & Value", rendered)
                self.assertIn("Close 1,100.00", rendered)
                self.assertIn("P/E 14.50", rendered)
                self.assertIn("Yield 4.20%", rendered)

                matched = analyzer.screen(
                    max_pe=15.0,
                    max_pb=4.0,
                    min_dividend_yield=3.5,
                    sort_by="dividend_yield_pct",
                    descending=True,
                )
                self.assertEqual([r.stock_symbol for r in matched], ["2330"])
                table = format_screen_results(matched)
                self.assertIn("1,100.00", table)
                self.assertIn("14.50", table)

            buf_cli = io.StringIO()
            with redirect_stdout(buf_cli):
                rc = cli.main(
                    [
                        "screen",
                        "--database",
                        db_url,
                        "--max-pe",
                        "15",
                        "--max-pb",
                        "4",
                        "--min-dividend-yield",
                        "3.5",
                        "--sort-by",
                        "pe_ratio",
                        "--asc",
                        "--json",
                    ]
                )
            self.assertEqual(rc, 0)
            parsed = json.loads(buf_cli.getvalue())
            self.assertEqual(len(parsed), 1)
            self.assertEqual(parsed[0]["stock_symbol"], "2330")
            self.assertEqual(parsed[0]["pe_ratio"], 14.5)

    def test_market_valuation_works_with_weekly_price_only(self):
        from stockcat.feed.valuation_feed import ValuationFeed
        from stockcat.feed.weekly_price_feed import WeeklyPriceFeed

        with Database("sqlite:///:memory:") as db:
            db.store(
                WeeklyPriceFeed(
                    (
                        {
                            "week_date": datetime.date(2026, 8, 17),
                            "trade_date": datetime.date(2026, 8, 21),
                            "stock_symbol": "2330",
                            "open_price": 790.0,
                            "high_price": 820.0,
                            "low_price": 780.0,
                            "close_price": 800.0,
                            "volume": 100000,
                            "turnover": 80000000.0,
                            "spread": 10.0,
                        },
                        {
                            "week_date": datetime.date(2026, 10, 12),
                            "trade_date": datetime.date(2026, 10, 16),
                            "stock_symbol": "2330",
                            "open_price": 980.0,
                            "high_price": 1020.0,
                            "low_price": 975.0,
                            "close_price": 1000.0,
                            "volume": 120000,
                            "turnover": 120000000.0,
                            "spread": 20.0,
                        },
                        {
                            "week_date": datetime.date(2026, 11, 16),
                            "trade_date": datetime.date(2026, 11, 20),
                            "stock_symbol": "2330",
                            "open_price": 1050.0,
                            "high_price": 1120.0,
                            "low_price": 1040.0,
                            "close_price": 1100.0,
                            "volume": 150000,
                            "turnover": 165000000.0,
                            "spread": 50.0,
                        },
                    )
                )
            )
            db.store(
                ValuationFeed(
                    (
                        {
                            "week_date": datetime.date(2026, 11, 16),
                            "trade_date": datetime.date(2026, 11, 20),
                            "stock_symbol": "2330",
                            "pe_ratio": 16.0,
                            "pb_ratio": 3.5,
                            "dividend_yield": 3.8,
                        },
                    )
                )
            )
            analyzer = FundamentalAnalyzer(database=db)
            mkt = analyzer.analyze_market_valuation("2330")
            self.assertEqual(mkt.latest_trade_date, datetime.date(2026, 11, 20))
            self.assertEqual(mkt.close_price, 1100.0)
            self.assertEqual(mkt.high_52w, 1120.0)
            self.assertEqual(mkt.low_52w, 780.0)
            self.assertEqual(mkt.return_1m_pct, 10.0)
            self.assertEqual(mkt.return_3m_pct, 37.5)
            self.assertEqual(mkt.pe_ratio, 16.0)
            self.assertEqual(mkt.dividend_yield_pct, 3.8)

    def test_dupont_decomposition_quarterly_and_yearly(self):
        with Database("sqlite:///:memory:") as db:
            _seed_sample_db(db)
            # Add Q4 2026 income + Q4 2026 balance sheet so full-year 2026 (4 quarters) exists
            db.store(
                IncomeStatementFeed(
                    (
                        {
                            "release_date": datetime.date(2027, 2, 15),
                            "stock_symbol": "2330",
                            "stmt_date": datetime.date(2026, 12, 31),
                            "account": "營業收入合計",
                            "account_order": 1,
                            "value": 800e9,
                        },
                        {
                            "release_date": datetime.date(2027, 2, 15),
                            "stock_symbol": "2330",
                            "stmt_date": datetime.date(2026, 12, 31),
                            "account": "本期淨利（淨損）",
                            "account_order": 2,
                            "value": 300e9,
                        },
                    )
                )
            )
            db.store(
                BalanceSheetFeed(
                    (
                        {
                            "release_date": datetime.date(2027, 2, 15),
                            "stock_symbol": "2330",
                            "stmt_date": datetime.date(2026, 12, 31),
                            "account": "資產總計",
                            "account_order": 1,
                            "value": 6000e9,
                        },
                        {
                            "release_date": datetime.date(2027, 2, 15),
                            "stock_symbol": "2330",
                            "stmt_date": datetime.date(2026, 12, 31),
                            "account": "權益總計",
                            "account_order": 2,
                            "value": 4000e9,
                        },
                    )
                )
            )

            analyzer = FundamentalAnalyzer(database=db)
            dupont = analyzer.analyze_dupont("2330")
            self.assertGreaterEqual(len(dupont.quarterly), 2)
            latest_q = dupont.quarterly[-1]
            # Single quarter: rev=800, ni=300, assets=6000, equity=4000
            self.assertEqual(latest_q["ros"], 37.5)
            self.assertEqual(latest_q["ato"], 13.33)
            self.assertEqual(latest_q["roa"], 5.0)
            self.assertEqual(latest_q["equity_multiplier"], 1.5)
            self.assertEqual(latest_q["roe"], 7.5)

            self.assertEqual(len(dupont.yearly), 1)
            y2026 = dupont.yearly[0]
            # Full year 2026: rev=3200, ni=1200, assets=6000, equity=4000
            self.assertEqual(y2026["date"], datetime.date(2026, 12, 31))
            self.assertEqual(y2026["ros"], 37.5)
            self.assertEqual(y2026["ato"], 53.33)
            self.assertEqual(y2026["roa"], 20.0)
            self.assertEqual(y2026["equity_multiplier"], 1.5)
            self.assertEqual(y2026["roe"], 30.0)


if __name__ == "__main__":
    unittest.main()
