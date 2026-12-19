import datetime
import io
import json
import tempfile
import unittest
from contextlib import redirect_stdout
from pathlib import Path
from unittest.mock import patch

import httpx

from stockcat import cli
from stockcat.database.database import Database
from stockcat.database.sqlite_database import SqliteDatabase
from stockcat.feed.operating_revenue_feed import OperatingRevenueFeed
from stockcat.feed.stock_symbol_feed import StockSymbolFeed
from stockcat.pipeline.batch_sync import (
    BatchSyncRunner,
    compute_incremental_start_date,
    load_watchlist,
    resolve_symbols,
)
from stockcat.pipeline.modern_sync import ModernSyncService
from stockcat.provider.finmind_provider import FinMindProvider
from stockcat.provider.http_client import HttpClient


class BatchAndIncrementalSyncTest(unittest.TestCase):
    def test_load_watchlist_and_resolve_symbols(self):
        with tempfile.TemporaryDirectory() as tmpdir:
            wl = Path(tmpdir) / "watchlist.txt"
            wl.write_text(
                "# Core semiconductors\n2330, 2454\n\n2317 # Hon Hai\n2330\n",
                encoding="utf-8",
            )
            self.assertEqual(load_watchlist(wl), ["2330", "2454", "2317"])

            with Database("sqlite:///:memory:") as db:
                db.store(
                    StockSymbolFeed(
                        (
                            {
                                "release_date": datetime.date(2026, 12, 16),
                                "stock_symbol": "1101",
                                "stock_name": "台泥",
                                "isin_code": "TW0001101004",
                                "listing_date": datetime.date(1962, 2, 9),
                                "market_category": "上市",
                                "industry_category": "水泥工業",
                                "cfi_code": "ESVUFR",
                            },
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
                        )
                    )
                )
                resolved = resolve_symbols(
                    symbols=["2308"],
                    watchlist_path=wl,
                    from_db=True,
                    database=db,
                    max_symbols=4,
                )
                self.assertEqual(resolved, ["2308", "2330", "2454", "2317"])

    def test_compute_incremental_start_date(self):
        fallback = datetime.date(2024, 1, 1)
        self.assertEqual(
            compute_incremental_start_date(None, fallback_start_date=fallback),
            fallback,
        )
        self.assertEqual(
            compute_incremental_start_date(
                datetime.date(2026, 9, 30),
                fallback_start_date=fallback,
                lookback_days=0,
            ),
            datetime.date(2026, 10, 1),
        )
        self.assertEqual(
            compute_incremental_start_date(
                datetime.date(2026, 9, 30),
                fallback_start_date=fallback,
                lookback_days=30,
            ),
            datetime.date(2026, 8, 31),
        )

    def test_incremental_sync_uses_latest_stmt_date_from_sqlite(self):
        requested_starts: dict[str, str] = {}

        def handler(request: httpx.Request) -> httpx.Response:
            sym = request.url.params["data_id"]
            requested_starts[sym] = request.url.params["start_date"]
            return httpx.Response(
                200,
                json={
                    "status": 200,
                    "msg": "success",
                    "data": [
                        {
                            "date": "2026-11-01",
                            "stock_id": sym,
                            "revenue": 500000000,
                            "revenue_month": 10,
                            "revenue_year": 2026,
                            "create_time": "2026-11-10",
                        }
                    ],
                },
            )

        with Database("sqlite:///:memory:") as db:
            # Pre-seed 2330 with September 2026 revenue; 2317 has no rows yet
            db.store(
                OperatingRevenueFeed(
                    (
                        {
                            "release_date": datetime.date(2026, 10, 10),
                            "stock_symbol": "2330",
                            "stmt_date": datetime.date(2026, 9, 30),
                            "account": "當月營收",
                            "account_order": 1,
                            "value": 450000000.0,
                        },
                    )
                )
            )
            self.assertEqual(
                db.get_latest_stmt_date("operating_revenue", "2330"),
                datetime.date(2026, 9, 30),
            )
            self.assertIsNone(db.get_latest_stmt_date("operating_revenue", "2317"))

            client = HttpClient(transport=httpx.MockTransport(handler))
            service = ModernSyncService(
                finmind_provider=FinMindProvider(api_token="", http_client=client),
                database=db,
            )
            service.sync(
                "operating_revenue",
                symbols=["2330", "2317"],
                start_date="2025-01-01",
                incremental=True,
                store=True,
            )

            self.assertEqual(requested_starts["2330"], "2026-10-01")
            self.assertEqual(requested_starts["2317"], "2025-01-01")
            self.assertEqual(
                db.get_latest_stmt_date("operating_revenue", "2330"),
                datetime.date(2026, 10, 31),
            )

    def test_batch_runner_resumes_from_checkpoint_after_rate_limit(self):
        call_log: list[str] = []
        state = {"rate_limit_once": True}

        def handler(request: httpx.Request) -> httpx.Response:
            sym = request.url.params["data_id"]
            call_log.append(sym)
            if sym == "2317" and state["rate_limit_once"]:
                state["rate_limit_once"] = False
                return httpx.Response(402, text="quota exceeded")
            return httpx.Response(
                200,
                json={
                    "status": 200,
                    "msg": "success",
                    "data": [
                        {
                            "date": "2026-11-01",
                            "stock_id": sym,
                            "revenue": 100000,
                            "revenue_month": 10,
                            "revenue_year": 2026,
                            "create_time": "2026-11-10",
                        }
                    ],
                },
            )

        with tempfile.TemporaryDirectory() as tmpdir:
            db_url = f"sqlite:///{Path(tmpdir) / 'batch.db'}"
            ckpt = Path(tmpdir) / "ckpt.json"

            client = HttpClient(transport=httpx.MockTransport(handler))
            service = ModernSyncService(
                finmind_provider=FinMindProvider(api_token="", http_client=client),
                database_url=db_url,
            )

            # Run 1: 2330 succeeds, 2317 hits HTTP 402 -> pauses cleanly
            runner1 = BatchSyncRunner(service, database_url=db_url, checkpoint_path=ckpt)
            report1 = runner1.run(
                ["operating_revenue"],
                symbols=["2330", "2317", "2454"],
                start_date="2026-01-01",
                incremental=True,
                store=True,
            )
            self.assertTrue(report1.rate_limited)
            self.assertEqual(report1.completed_count, 1)
            self.assertEqual(report1.records_stored, 1)
            self.assertTrue(ckpt.is_file())

            # Run 2: resumes — skips 2330, completes 2317 & 2454
            runner2 = BatchSyncRunner(service, database_url=db_url, checkpoint_path=ckpt)
            report2 = runner2.run(
                ["operating_revenue"],
                symbols=["2330", "2317", "2454"],
                start_date="2026-01-01",
                incremental=True,
                store=True,
            )
            self.assertFalse(report2.rate_limited)
            self.assertEqual(report2.skipped_count, 1)
            self.assertEqual(report2.completed_count, 2)
            self.assertEqual(report2.records_stored, 2)
            # 2330 was only fetched once across both runs!
            self.assertEqual(call_log, ["2330", "2317", "2317", "2454"])

            with SqliteDatabase(db_url) as db:
                self.assertEqual(
                    set(db.get_latest_stmt_dates("operating_revenue").keys()),
                    {"2330", "2317", "2454"},
                )

    def test_batch_runner_isolates_per_symbol_errors(self):
        def handler(request: httpx.Request) -> httpx.Response:
            sym = request.url.params["data_id"]
            if sym == "BAD1":
                return httpx.Response(200, json={"status": 400, "msg": "invalid data_id"})
            return httpx.Response(
                200,
                json={
                    "status": 200,
                    "msg": "success",
                    "data": [
                        {
                            "date": "2026-11-01",
                            "stock_id": sym,
                            "revenue": 123000,
                            "revenue_month": 10,
                            "revenue_year": 2026,
                            "create_time": "2026-11-10",
                        }
                    ],
                },
            )

        with tempfile.TemporaryDirectory() as tmpdir:
            db_url = f"sqlite:///{Path(tmpdir) / 'err.db'}"
            client = HttpClient(transport=httpx.MockTransport(handler))
            service = ModernSyncService(
                finmind_provider=FinMindProvider(api_token="", http_client=client),
                database_url=db_url,
            )
            runner = BatchSyncRunner(service, database_url=db_url, checkpoint_path=None)
            report = runner.run(
                ["operating_revenue"],
                symbols=["BAD1", "2330"],
                start_date="2026-01-01",
            )
            self.assertEqual(report.failed_count, 1)
            self.assertEqual(report.completed_count, 1)
            self.assertIn("operating_revenue:BAD1", report.errors)

    def test_cli_sync_batch_watchlist_end_to_end(self):
        def handler(request: httpx.Request) -> httpx.Response:
            sym = request.url.params["data_id"]
            dataset = request.url.params["dataset"]
            if dataset == "TaiwanStockMonthRevenue":
                return httpx.Response(
                    200,
                    json={
                        "status": 200,
                        "msg": "success",
                        "data": [
                            {
                                "date": "2026-11-01",
                                "stock_id": sym,
                                "revenue": 900000,
                                "revenue_month": 10,
                                "revenue_year": 2026,
                                "create_time": "2026-11-10",
                            }
                        ],
                    },
                )
            return httpx.Response(
                200,
                json={
                    "status": 200,
                    "msg": "success",
                    "data": [
                        {
                            "date": "2026-09-30",
                            "stock_id": sym,
                            "type": "EPS",
                            "value": 12.5,
                            "origin_name": "基本每股盈餘（元）",
                        }
                    ],
                },
            )

        with tempfile.TemporaryDirectory() as tmpdir:
            wl = Path(tmpdir) / "wl.txt"
            wl.write_text("2330\n2454\n", encoding="utf-8")
            db_url = f"sqlite:///{Path(tmpdir) / 'cli_batch.db'}"
            ckpt = str(Path(tmpdir) / "cli_ckpt.json")

            client = HttpClient(transport=httpx.MockTransport(handler))
            mock_service = ModernSyncService(
                finmind_provider=FinMindProvider(api_token="", http_client=client),
                database_url=db_url,
            )

            buf = io.StringIO()
            with patch("stockcat.cli.ModernSyncService", return_value=mock_service):
                with redirect_stdout(buf):
                    rc = cli.main(
                        [
                            "sync-batch",
                            "--dataset",
                            "operating_revenue",
                            "--dataset",
                            "income_statement",
                            "--watchlist",
                            str(wl),
                            "--start-date",
                            "2026-01-01",
                            "--database",
                            db_url,
                            "--checkpoint",
                            ckpt,
                            "--json",
                        ]
                    )

            self.assertEqual(rc, 0)
            payload = json.loads(buf.getvalue())
            self.assertEqual(payload["total_tasks"], 4)
            self.assertEqual(payload["completed_count"], 4)
            self.assertEqual(payload["records_stored"], 4)
            self.assertFalse(payload["rate_limited"])

    def test_modern_sync_service_request_delay_configures_http_client(self):
        with ModernSyncService(request_delay=6.5, cache_dir=None) as service:
            self.assertEqual(service.request_delay, 6.5)
            self.assertIsNotNone(service._shared_client)
            self.assertEqual(service._shared_client.min_interval_seconds, 6.5)

        with self.assertRaises(ValueError):
            ModernSyncService(request_delay=-1.0, cache_dir=None)

    def test_batch_sync_rate_limit_wait_retries_then_succeeds(self):
        attempts: dict[str, int] = {"2330": 0, "2454": 0}

        def handler(request: httpx.Request) -> httpx.Response:
            sym = request.url.params["data_id"]
            attempts[sym] += 1
            if sym == "2454" and attempts[sym] <= 2:
                return httpx.Response(402, json={"status": 402, "msg": "quota exceeded"})
            return httpx.Response(
                200,
                json={
                    "status": 200,
                    "msg": "success",
                    "data": [
                        {
                            "date": "2026-11-01",
                            "stock_id": sym,
                            "revenue": 123000,
                            "revenue_month": 10,
                            "revenue_year": 2026,
                            "create_time": "2026-11-10",
                        }
                    ],
                },
            )

        slept: list[float] = []
        with tempfile.TemporaryDirectory() as tmpdir:
            db_url = f"sqlite:///{Path(tmpdir) / 'wait.db'}"
            ckpt = Path(tmpdir) / "ckpt.json"
            client = HttpClient(transport=httpx.MockTransport(handler))
            service = ModernSyncService(
                finmind_provider=FinMindProvider(api_token="", http_client=client),
                database_url=db_url,
            )
            runner = BatchSyncRunner(
                service,
                database_url=db_url,
                checkpoint_path=ckpt,
                sleep_fn=slept.append,
            )
            report = runner.run(
                ["operating_revenue"],
                symbols=["2330", "2454"],
                start_date="2026-01-01",
                rate_limit_wait=600.0,
                max_rate_limit_retries=2,
            )

            self.assertFalse(report.rate_limited)
            self.assertEqual(report.completed_count, 2)
            self.assertEqual(report.records_stored, 2)
            self.assertEqual(slept, [600.0, 600.0])

    def test_batch_sync_rate_limit_wait_stops_after_max_retries(self):
        def handler(request: httpx.Request) -> httpx.Response:
            return httpx.Response(402, json={"status": 402, "msg": "quota exceeded"})

        slept: list[float] = []
        with tempfile.TemporaryDirectory() as tmpdir:
            db_url = f"sqlite:///{Path(tmpdir) / 'wait_fail.db'}"
            ckpt = Path(tmpdir) / "ckpt.json"
            client = HttpClient(transport=httpx.MockTransport(handler))
            service = ModernSyncService(
                finmind_provider=FinMindProvider(api_token="", http_client=client),
                database_url=db_url,
            )
            runner = BatchSyncRunner(
                service,
                database_url=db_url,
                checkpoint_path=ckpt,
                sleep_fn=slept.append,
            )
            report = runner.run(
                ["operating_revenue"],
                symbols=["2330"],
                start_date="2026-01-01",
                rate_limit_wait=120.0,
                max_rate_limit_retries=1,
            )

            self.assertTrue(report.rate_limited)
            self.assertEqual(report.completed_count, 0)
            self.assertEqual(slept, [120.0])

    def test_cli_sync_batch_passes_delay_and_rate_limit_wait(self):
        parser = cli.build_parser()
        args = parser.parse_args(
            [
                "sync-batch",
                "--dataset",
                "operating_revenue",
                "--symbol",
                "2330",
                "--delay",
                "6.5",
                "--rate-limit-wait",
                "3600",
                "--max-rate-limit-retries",
                "5",
            ]
        )
        self.assertEqual(args.delay, 6.5)
        self.assertEqual(args.rate_limit_wait, 3600.0)
        self.assertEqual(args.max_rate_limit_retries, 5)

        sync_args = parser.parse_args(
            ["sync", "--dataset", "operating_revenue", "--symbol", "2330", "--delay", "12.5"]
        )
        self.assertEqual(sync_args.delay, 12.5)


if __name__ == "__main__":
    unittest.main()

