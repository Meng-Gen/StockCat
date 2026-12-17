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


if __name__ == "__main__":
    unittest.main()
