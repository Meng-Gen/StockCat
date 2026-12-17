import datetime
import json
import tempfile
import unittest
from pathlib import Path

import httpx

from stockcat.provider.base import (
    ApiResponseError,
    RateLimitError,
    clean_record_keys,
    parse_iso_date,
    parse_number,
    parse_roc_date,
)
from stockcat.provider.http_client import HttpClient


class BaseHelpersTest(unittest.TestCase):
    def test_clean_record_keys(self):
        cleaned = clean_record_keys({"主旨 ": "公告", " 公司代號": "2330"})
        self.assertEqual(cleaned, {"主旨": "公告", "公司代號": "2330"})

    def test_parse_number(self):
        self.assertEqual(parse_number("1,234,567"), 1234567.0)
        self.assertEqual(parse_number("(27,540)"), -27540.0)
        self.assertAlmostEqual(parse_number("20.5%"), 0.205)
        self.assertIsNone(parse_number("－"))
        self.assertIsNone(parse_number("N/A"))
        self.assertIsNone(parse_number(""))
        self.assertIsNone(parse_number(True))

    def test_parse_iso_and_roc_dates(self):
        self.assertEqual(parse_iso_date("2026-08-19"), datetime.date(2026, 8, 19))
        self.assertEqual(parse_iso_date("2026-08-19 15:47:30"), datetime.date(2026, 8, 19))
        self.assertEqual(parse_iso_date("20260819"), datetime.date(2026, 8, 19))
        self.assertEqual(parse_roc_date("1150819"), datetime.date(2026, 8, 19))
        self.assertEqual(parse_roc_date("115/08/19"), datetime.date(2026, 8, 19))
        self.assertEqual(parse_roc_date("11507"), datetime.date(2026, 7, 31))
        self.assertEqual(parse_roc_date("115/02"), datetime.date(2026, 2, 28))
        self.assertIsNone(parse_roc_date("－"))


class HttpClientTest(unittest.TestCase):
    def test_retries_on_transient_503_and_succeeds(self):
        calls = {"count": 0}
        sleeps: list[float] = []

        def handler(request: httpx.Request) -> httpx.Response:
            calls["count"] += 1
            if calls["count"] == 1:
                return httpx.Response(503, text="busy")
            return httpx.Response(200, json={"ok": True})

        with HttpClient(
            transport=httpx.MockTransport(handler),
            max_retries=2,
            backoff_factor=0.5,
            sleep_fn=sleeps.append,
        ) as client:
            payload = client.get_json("https://example.test/api")

        self.assertEqual(payload, {"ok": True})
        self.assertEqual(calls["count"], 2)
        self.assertEqual(sleeps, [0.5])

    def test_honors_retry_after_and_raises_rate_limit(self):
        sleeps: list[float] = []

        def handler(request: httpx.Request) -> httpx.Response:
            return httpx.Response(429, headers={"Retry-After": "3"})

        with HttpClient(
            transport=httpx.MockTransport(handler),
            max_retries=1,
            sleep_fn=sleeps.append,
        ) as client:
            with self.assertRaises(RateLimitError):
                client.get_json("https://example.test/limited")

        self.assertEqual(sleeps, [3.0])

    def test_http_402_raises_rate_limit_immediately(self):
        def handler(request: httpx.Request) -> httpx.Response:
            return httpx.Response(402, text="quota exceeded")

        with HttpClient(transport=httpx.MockTransport(handler), max_retries=3) as client:
            with self.assertRaises(RateLimitError):
                client.get_json("https://example.test/quota")

    def test_http_404_raises_api_response_error(self):
        def handler(request: httpx.Request) -> httpx.Response:
            return httpx.Response(404, text="not found")

        with HttpClient(transport=httpx.MockTransport(handler)) as client:
            with self.assertRaises(ApiResponseError):
                client.get_bytes("https://example.test/missing")

    def test_disk_cache_avoids_duplicate_requests(self):
        calls = {"count": 0}

        def handler(request: httpx.Request) -> httpx.Response:
            calls["count"] += 1
            return httpx.Response(200, content=json.dumps({"n": calls["count"]}).encode("utf-8"))

        with tempfile.TemporaryDirectory() as tmpdir:
            with HttpClient(
                transport=httpx.MockTransport(handler),
                cache_dir=Path(tmpdir),
                cache_ttl_seconds=3600,
            ) as client:
                first = client.get_json("https://example.test/data", params={"id": "2330"})
                second = client.get_json("https://example.test/data", params={"id": "2330"})
                bypass = client.get_json(
                    "https://example.test/data",
                    params={"id": "2330"},
                    use_cache=False,
                )

        self.assertEqual(first, {"n": 1})
        self.assertEqual(second, {"n": 1})
        self.assertEqual(bypass, {"n": 2})
        self.assertEqual(calls["count"], 2)


if __name__ == "__main__":
    unittest.main()
