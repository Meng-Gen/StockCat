from __future__ import annotations

import hashlib
import json
import logging
import time
from pathlib import Path
from typing import Any, Callable

import httpx

from stockcat.provider.base import ApiResponseError, RateLimitError

DEFAULT_USER_AGENT = "StockCat/0.2 (+https://github.com/Meng-Gen/StockCat)"
RETRYABLE_STATUS_CODES = frozenset({429, 500, 502, 503, 504})


class HttpClient:
    """Resilient HTTP client replacing legacy os.system('curl ...').

    Features:
    - HTTPS with automatic redirect following
    - Exponential backoff retries on 429 / 5xx / transient transport errors
    - Optional minimum request interval throttling
    - Optional on-disk response cache with TTL
    - Injectable httpx transport and sleep function for deterministic unit tests
    """

    def __init__(
        self,
        *,
        timeout: float = 30.0,
        max_retries: int = 3,
        backoff_factor: float = 1.0,
        min_interval_seconds: float = 0.0,
        cache_dir: str | Path | None = None,
        cache_ttl_seconds: float | None = None,
        user_agent: str = DEFAULT_USER_AGENT,
        default_headers: dict[str, str] | None = None,
        transport: httpx.BaseTransport | None = None,
        sleep_fn: Callable[[float], None] = time.sleep,
        monotonic_fn: Callable[[], float] = time.monotonic,
    ) -> None:
        self.logger = logging.getLogger(__name__)
        self.max_retries = max_retries
        self.backoff_factor = backoff_factor
        self.min_interval_seconds = min_interval_seconds
        self.cache_dir = Path(cache_dir) if cache_dir is not None else None
        self.cache_ttl_seconds = cache_ttl_seconds
        self._sleep = sleep_fn
        self._monotonic = monotonic_fn
        self._last_request_at: float | None = None

        headers = {"User-Agent": user_agent}
        if default_headers:
            headers.update(default_headers)

        self._client = httpx.Client(
            timeout=timeout,
            follow_redirects=True,
            headers=headers,
            transport=transport,
        )

    def __enter__(self) -> HttpClient:
        return self

    def __exit__(self, exc_type: Any, exc: Any, tb: Any) -> None:
        self.close()

    def close(self) -> None:
        self._client.close()

    def get_bytes(
        self,
        url: str,
        *,
        params: dict[str, Any] | None = None,
        headers: dict[str, str] | None = None,
        use_cache: bool = True,
    ) -> bytes:
        cache_path = self._build_cache_path(url, params) if (use_cache and self.cache_dir) else None
        if cache_path is not None:
            cached = self._read_cache(cache_path)
            if cached is not None:
                return cached

        response = self._request_with_retry("GET", url, params=params, headers=headers)
        content = response.content

        if cache_path is not None:
            self._write_cache(cache_path, content)

        return content

    def get_json(
        self,
        url: str,
        *,
        params: dict[str, Any] | None = None,
        headers: dict[str, str] | None = None,
        use_cache: bool = True,
    ) -> Any:
        raw = self.get_bytes(url, params=params, headers=headers, use_cache=use_cache)
        try:
            return json.loads(raw.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError) as exc:
            raise ApiResponseError(f"Invalid JSON response from {url}: {exc}") from exc

    def _request_with_retry(
        self,
        method: str,
        url: str,
        *,
        params: dict[str, Any] | None = None,
        headers: dict[str, str] | None = None,
    ) -> httpx.Response:
        last_error: Exception | None = None

        for attempt in range(self.max_retries + 1):
            self._throttle()
            try:
                response = self._client.request(method, url, params=params, headers=headers)
            except httpx.TransportError as exc:
                last_error = exc
                if attempt < self.max_retries:
                    delay = self.backoff_factor * (2**attempt)
                    self.logger.warning(
                        "Transport error on %s (attempt %d/%d): %s; retrying in %.1fs",
                        url,
                        attempt + 1,
                        self.max_retries + 1,
                        exc,
                        delay,
                    )
                    self._sleep(delay)
                    continue
                raise ApiResponseError(f"HTTP transport error for {url}: {exc}") from exc

            if response.status_code == 402:
                raise RateLimitError(f"API quota exceeded (HTTP 402) for {url}")

            if response.status_code in RETRYABLE_STATUS_CODES:
                if attempt < self.max_retries:
                    delay = self._retry_delay(response, attempt)
                    self.logger.warning(
                        "HTTP %d on %s (attempt %d/%d); retrying in %.1fs",
                        response.status_code,
                        url,
                        attempt + 1,
                        self.max_retries + 1,
                        delay,
                    )
                    self._sleep(delay)
                    continue
                if response.status_code == 429:
                    raise RateLimitError(f"Rate limited (HTTP 429) for {url}")
                raise ApiResponseError(
                    f"HTTP {response.status_code} from {url} after {self.max_retries + 1} attempts"
                )

            if response.status_code >= 400:
                raise ApiResponseError(
                    f"HTTP {response.status_code} from {url}: {response.text[:200]}"
                )

            return response

        raise ApiResponseError(f"Request failed for {url}: {last_error}")

    def _retry_delay(self, response: httpx.Response, attempt: int) -> float:
        retry_after = response.headers.get("Retry-After")
        if retry_after:
            try:
                return max(0.0, float(retry_after))
            except ValueError:
                pass
        return self.backoff_factor * (2**attempt)

    def _throttle(self) -> None:
        if self.min_interval_seconds <= 0:
            return
        now = self._monotonic()
        if self._last_request_at is not None:
            elapsed = now - self._last_request_at
            remaining = self.min_interval_seconds - elapsed
            if remaining > 0:
                self._sleep(remaining)
        self._last_request_at = self._monotonic()

    def _build_cache_path(self, url: str, params: dict[str, Any] | None) -> Path:
        assert self.cache_dir is not None
        normalized_params = sorted((str(k), str(v)) for k, v in (params or {}).items())
        key_payload = json.dumps({"url": url, "params": normalized_params}, sort_keys=True)
        digest = hashlib.sha256(key_payload.encode("utf-8")).hexdigest()
        return self.cache_dir / f"{digest}.bin"

    def _read_cache(self, cache_path: Path) -> bytes | None:
        if not cache_path.is_file():
            return None
        if self.cache_ttl_seconds is not None:
            age = time.time() - cache_path.stat().st_mtime
            if age > self.cache_ttl_seconds:
                return None
        return cache_path.read_bytes()

    def _write_cache(self, cache_path: Path, content: bytes) -> None:
        cache_path.parent.mkdir(parents=True, exist_ok=True)
        cache_path.write_bytes(content)
