import io
import json
import unittest
from contextlib import redirect_stdout
from unittest.mock import patch

import httpx

from stockcat import cli
from stockcat.pipeline.modern_sync import ModernSyncService
from stockcat.provider.finmind_provider import FinMindProvider
from stockcat.provider.http_client import HttpClient
from stockcat.provider.openapi_provider import TwseTpexOpenApiProvider


class FakeDatabase:
    def __init__(self):
        self.stored_feeds = []

    def store(self, feed):
        self.stored_feeds.append(feed)


class ModernSyncAndCliTest(unittest.TestCase):
    def test_sync_multi_symbol_and_store_to_database(self):
        def handler(request: httpx.Request) -> httpx.Response:
            data_id = request.url.params.get("data_id")
            return httpx.Response(
                200,
                json={
                    "status": 200,
                    "msg": "success",
                    "data": [
                        {
                            "date": "2026-11-01",
                            "stock_id": data_id,
                            "revenue": 1000000 if data_id == "2330" else 500000,
                            "revenue_month": 10,
                            "revenue_year": 2026,
                            "create_time": "2026-11-10",
                        }
                    ],
                },
            )

        client = HttpClient(transport=httpx.MockTransport(handler))
        fake_db = FakeDatabase()
        service = ModernSyncService(
            finmind_provider=FinMindProvider(api_token="", http_client=client),
            database=fake_db,
        )

        feed = service.sync(
            "operating_revenue",
            symbols=["2330", "2317"],
            start_date="2026-01-01",
            store=True,
        )
        self.assertEqual(len(feed.get()), 2)
        self.assertEqual(len(fake_db.stored_feeds), 1)
        self.assertEqual({r["stock_symbol"] for r in feed.get()}, {"2330", "2317"})

    def test_sync_validation_errors(self):
        service = ModernSyncService()
        try:
            with self.assertRaises(ValueError):
                service.fetch("unknown_dataset")
            with self.assertRaises(ValueError):
                service.fetch("balance_sheet", source="finmind")  # missing symbols
            with self.assertRaises(ValueError):
                service.fetch("cash_flow", source="openapi")
        finally:
            service.close()

    def test_cli_sync_json_output(self):
        def handler(request: httpx.Request) -> httpx.Response:
            return httpx.Response(
                200,
                json=[
                    {
                        "出表日期": "1151110",
                        "資料年月": "11510",
                        "公司代號": "2330",
                        "營業收入-當月營收": "586890319",
                    }
                ],
            )

        client = HttpClient(transport=httpx.MockTransport(handler))
        mock_service = ModernSyncService(
            openapi_provider=TwseTpexOpenApiProvider(http_client=client),
        )

        buf = io.StringIO()
        with patch("stockcat.cli.ModernSyncService", return_value=mock_service):
            with redirect_stdout(buf):
                rc = cli.main(
                    [
                        "sync",
                        "--dataset",
                        "operating_revenue",
                        "--source",
                        "openapi",
                        "--market",
                        "twse",
                        "--json",
                    ]
                )

        self.assertEqual(rc, 0)
        parsed = json.loads(buf.getvalue())
        self.assertEqual(len(parsed), 1)
        self.assertEqual(parsed[0]["stock_symbol"], "2330")
        self.assertEqual(parsed[0]["stmt_date"], "2026-10-31")


if __name__ == "__main__":
    unittest.main()
