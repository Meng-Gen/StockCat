from __future__ import annotations

import datetime
import json
import logging
import re
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable

from stockcat.database.database import Database
from stockcat.pipeline.modern_sync import (
    DEFAULT_SOURCE_BY_DATASET,
    SUPPORTED_DATASETS,
    ModernSyncService,
)
from stockcat.provider.base import RateLimitError, parse_iso_date, week_start_date

DEFAULT_CHECKPOINT_PATH = "./stockcat/data/checkpoints/batch_sync.json"

_PER_SYMBOL_DATASETS = frozenset(
    {
        "operating_revenue",
        "balance_sheet",
        "income_statement",
        "cash_flow",
        "dividend_policy",
        "capital_increase_history",
        "daily_price",
        "weekly_price",
        "valuation",
    }
)
_SYMBOL_SPLIT_RE = re.compile(r"[\s,]+")


def load_watchlist(path: str | Path) -> list[str]:
    """Load stock symbols from a text file (supports newline/comma separators and # comments)."""
    watchlist_path = Path(path)
    if not watchlist_path.is_file():
        raise FileNotFoundError(f"Watchlist file not found: {watchlist_path}")

    symbols: list[str] = []
    seen: set[str] = set()
    for raw_line in watchlist_path.read_text(encoding="utf-8").splitlines():
        line = raw_line.split("#", 1)[0].strip()
        if not line:
            continue
        for token in _SYMBOL_SPLIT_RE.split(line):
            symbol = token.strip()
            if symbol and symbol not in seen:
                seen.add(symbol)
                symbols.append(symbol)
    return symbols


def resolve_symbols(
    *,
    symbols: list[str] | None = None,
    watchlist_path: str | Path | None = None,
    from_db: bool = False,
    database: Database | None = None,
    database_url: str | None = None,
    max_symbols: int | None = None,
) -> list[str]:
    """Resolve and deduplicate target stock symbols from CLI args, watchlist, and/or DB."""
    resolved: list[str] = []
    seen: set[str] = set()

    def _add(sym: str) -> None:
        cleaned = sym.strip()
        if cleaned and cleaned not in seen:
            seen.add(cleaned)
            resolved.append(cleaned)

    for sym in symbols or []:
        _add(sym)

    if watchlist_path is not None:
        for sym in load_watchlist(watchlist_path):
            _add(sym)

    if from_db:
        if database is not None:
            db_rows = database.get_stock_symbol_list()
        else:
            with Database(database_url) as db:
                db_rows = db.get_stock_symbol_list()
        for row in db_rows:
            _add(str(row["stock_symbol"]))

    if max_symbols is not None:
        if max_symbols < 0:
            raise ValueError("max_symbols must be >= 0")
        resolved = resolved[:max_symbols]

    return resolved


def compute_incremental_start_date(
    latest_stmt_date: datetime.date | None,
    *,
    fallback_start_date: datetime.date,
    lookback_days: int = 0,
) -> datetime.date:
    """Compute incremental query start date from latest stored stmt_date.

    - When no rows exist yet, falls back to ``fallback_start_date``.
    - When ``lookback_days > 0``, subtracts ``lookback_days`` from ``latest_stmt_date``
      to re-fetch recent periods (useful for restatements).
    - Otherwise starts on ``latest_stmt_date + 1 day`` to fetch only newer periods.
    """
    if latest_stmt_date is None:
        return fallback_start_date
    if lookback_days > 0:
        return latest_stmt_date - datetime.timedelta(days=lookback_days)
    return latest_stmt_date + datetime.timedelta(days=1)


class BatchCheckpoint:
    """Atomic JSON checkpoint tracking completed and failed batch sync tasks."""

    def __init__(self, path: str | Path | None) -> None:
        self.path = Path(path) if path is not None else None
        self.completed: set[str] = set()
        self.failed: dict[str, str] = {}
        self.total_records_stored: int = 0
        self.started_at: str = datetime.datetime.now(datetime.timezone.utc).isoformat()
        self.updated_at: str = self.started_at

    def load(self) -> None:
        if self.path is None or not self.path.is_file():
            return
        data = json.loads(self.path.read_text(encoding="utf-8"))
        self.completed = set(data.get("completed", []))
        self.failed = dict(data.get("failed", {}))
        self.total_records_stored = int(data.get("total_records_stored", 0))
        self.started_at = str(data.get("started_at", self.started_at))
        self.updated_at = str(data.get("updated_at", self.updated_at))

    def reset(self) -> None:
        self.completed.clear()
        self.failed.clear()
        self.total_records_stored = 0
        now = datetime.datetime.now(datetime.timezone.utc).isoformat()
        self.started_at = now
        self.updated_at = now
        if self.path is not None and self.path.is_file():
            self.path.unlink()

    def is_completed(self, task_key: str) -> bool:
        return task_key in self.completed

    def mark_completed(self, task_key: str, records: int) -> None:
        self.completed.add(task_key)
        self.failed.pop(task_key, None)
        self.total_records_stored += records
        self.updated_at = datetime.datetime.now(datetime.timezone.utc).isoformat()

    def mark_failed(self, task_key: str, error_message: str) -> None:
        self.failed[task_key] = error_message
        self.updated_at = datetime.datetime.now(datetime.timezone.utc).isoformat()

    def save(self) -> None:
        if self.path is None:
            return
        self.path.parent.mkdir(parents=True, exist_ok=True)
        payload = {
            "started_at": self.started_at,
            "updated_at": self.updated_at,
            "total_records_stored": self.total_records_stored,
            "completed": sorted(self.completed),
            "failed": self.failed,
        }
        tmp_path = self.path.with_suffix(self.path.suffix + ".tmp")
        tmp_path.write_text(
            json.dumps(payload, ensure_ascii=False, indent=2),
            encoding="utf-8",
        )
        tmp_path.replace(self.path)


@dataclass
class BatchSyncReport:
    datasets: list[str]
    total_tasks: int = 0
    completed_count: int = 0
    skipped_count: int = 0
    failed_count: int = 0
    records_stored: int = 0
    rate_limited: bool = False
    checkpoint_path: str | None = None
    errors: dict[str, str] = field(default_factory=dict)

    def to_dict(self) -> dict[str, Any]:
        return {
            "datasets": self.datasets,
            "total_tasks": self.total_tasks,
            "completed_count": self.completed_count,
            "skipped_count": self.skipped_count,
            "failed_count": self.failed_count,
            "records_stored": self.records_stored,
            "rate_limited": self.rate_limited,
            "checkpoint_path": self.checkpoint_path,
            "errors": self.errors,
        }


class BatchSyncRunner:
    """Quota-friendly, resumable batch & incremental sync orchestrator."""

    def __init__(
        self,
        sync_service: ModernSyncService,
        *,
        database: Database | None = None,
        database_url: str | None = None,
        checkpoint_path: str | Path | None = DEFAULT_CHECKPOINT_PATH,
        progress_fn: Callable[[str], None] | None = None,
        sleep_fn: Callable[[float], None] = time.sleep,
    ) -> None:
        self.logger = logging.getLogger(__name__)
        self.sync_service = sync_service
        self._database = database
        self._database_url = database_url
        self.checkpoint = BatchCheckpoint(checkpoint_path)
        self._progress_fn = progress_fn
        self._sleep = sleep_fn

    def run(
        self,
        datasets: list[str],
        *,
        symbols: list[str] | None = None,
        source: str | None = None,
        start_date: str | datetime.date | None = None,
        end_date: str | datetime.date | None = None,
        incremental: bool = True,
        lookback_days: int = 0,
        market: str = "all",
        common_stocks_only: bool = True,
        store: bool = True,
        use_cache: bool = True,
        resume: bool = True,
        reset_checkpoint: bool = False,
        fail_fast: bool = False,
        rate_limit_wait: float = 0.0,
        max_rate_limit_retries: int = 3,
    ) -> BatchSyncReport:
        if not datasets:
            raise ValueError("At least one dataset must be specified")
        if rate_limit_wait < 0:
            raise ValueError(f"rate_limit_wait must be >= 0, got {rate_limit_wait}")
        if max_rate_limit_retries < 0:
            raise ValueError(
                f"max_rate_limit_retries must be >= 0, got {max_rate_limit_retries}"
            )
        for ds in datasets:
            if ds not in SUPPORTED_DATASETS:
                raise ValueError(
                    f"Unsupported dataset {ds!r}; expected one of {', '.join(SUPPORTED_DATASETS)}"
                )

        if reset_checkpoint:
            self.checkpoint.reset()
        elif resume:
            self.checkpoint.load()

        fallback_start = (
            parse_iso_date(start_date)
            if start_date is not None
            else datetime.date(datetime.date.today().year - 1, 1, 1)
        )
        assert fallback_start is not None
        parsed_end = parse_iso_date(end_date) if end_date is not None else None

        tasks: list[tuple[str, str, str | None]] = []
        for ds in datasets:
            effective_source = source or DEFAULT_SOURCE_BY_DATASET[ds]
            if ds == "stock_symbol" or effective_source == "openapi":
                tasks.append((ds, effective_source, None))
            else:
                if not symbols:
                    raise ValueError(
                        f"Symbols are required for dataset {ds!r} (pass --symbol, --watchlist, or --from-db)"
                    )
                for sym in symbols:
                    tasks.append((ds, effective_source, sym))

        report = BatchSyncReport(
            datasets=list(datasets),
            total_tasks=len(tasks),
            checkpoint_path=str(self.checkpoint.path) if self.checkpoint.path else None,
        )

        owns_db = self._database is None and (store or incremental)
        db = self._database or (Database(self._database_url) if owns_db else None)

        try:
            latest_dates_by_dataset: dict[str, dict[str, datetime.date]] = {}
            if incremental and db is not None:
                for ds in set(datasets):
                    if ds in _PER_SYMBOL_DATASETS:
                        latest_dates_by_dataset[ds] = db.get_latest_stmt_dates(ds)

            for idx, (ds, effective_source, symbol) in enumerate(tasks, start=1):
                task_key = f"{ds}:{symbol}" if symbol is not None else f"{ds}:{effective_source}:{market}"
                if resume and self.checkpoint.is_completed(task_key):
                    report.skipped_count += 1
                    self._emit(f"[{idx}/{len(tasks)}] SKIP {task_key} (already in checkpoint)")
                    continue

                task_start: datetime.date | None = fallback_start
                if symbol is not None and incremental:
                    latest = latest_dates_by_dataset.get(ds, {}).get(symbol)
                    if ds == "weekly_price" and latest is not None and lookback_days == 0:
                        if parsed_end is not None and latest >= parsed_end:
                            report.skipped_count += 1
                            self.checkpoint.mark_completed(task_key, 0)
                            self.checkpoint.save()
                            self._emit(
                                f"[{idx}/{len(tasks)}] SKIP {task_key} (up to date: latest={latest})"
                            )
                            continue
                        task_start = week_start_date(latest)
                    else:
                        task_start = compute_incremental_start_date(
                            latest,
                            fallback_start_date=fallback_start,
                            lookback_days=lookback_days,
                        )
                        if parsed_end is not None and task_start > parsed_end:
                            report.skipped_count += 1
                            self.checkpoint.mark_completed(task_key, 0)
                            self.checkpoint.save()
                            self._emit(
                                f"[{idx}/{len(tasks)}] SKIP {task_key} (up to date: latest={latest})"
                            )
                            continue

                rate_limit_attempts = 0
                while True:
                    try:
                        feed = self.sync_service.fetch(
                            ds,
                            source=effective_source,
                            symbols=[symbol] if symbol is not None else None,
                            start_date=task_start if symbol is not None else None,
                            end_date=parsed_end if symbol is not None else None,
                            market=market,
                            common_stocks_only=common_stocks_only,
                            use_cache=use_cache,
                        )
                        row_count = len(feed.get())
                        if store and db is not None and row_count > 0:
                            db.store(feed)
                            report.records_stored += row_count

                        report.completed_count += 1
                        self.checkpoint.mark_completed(task_key, row_count if store else 0)
                        self.checkpoint.save()
                        start_info = f" start={task_start}" if symbol is not None else ""
                        self._emit(
                            f"[{idx}/{len(tasks)}] OK {task_key}{start_info} -> {row_count} records"
                        )
                        break
                    except RateLimitError as exc:
                        if rate_limit_wait > 0 and rate_limit_attempts < max_rate_limit_retries:
                            rate_limit_attempts += 1
                            self.checkpoint.save()
                            self._emit(
                                f"[{idx}/{len(tasks)}] RATE LIMITED on {task_key}: {exc}. "
                                f"Waiting {rate_limit_wait:g}s before retry "
                                f"({rate_limit_attempts}/{max_rate_limit_retries})..."
                            )
                            self._sleep(rate_limit_wait)
                            continue
                        report.rate_limited = True
                        report.errors[task_key] = str(exc)
                        self.checkpoint.save()
                        self._emit(
                            f"[{idx}/{len(tasks)}] RATE LIMITED on {task_key}: {exc}. "
                            "Progress saved; re-run to resume."
                        )
                        break
                    except KeyboardInterrupt:
                        self.checkpoint.save()
                        raise
                    except Exception as exc:
                        report.failed_count += 1
                        report.errors[task_key] = str(exc)
                        self.checkpoint.mark_failed(task_key, str(exc))
                        self.checkpoint.save()
                        self._emit(f"[{idx}/{len(tasks)}] FAIL {task_key}: {exc}")
                        if fail_fast:
                            raise
                        break

                if report.rate_limited:
                    break
        finally:
            if owns_db and db is not None:
                db.close()

        return report

    def _emit(self, message: str) -> None:
        self.logger.info(message)
        if self._progress_fn is not None:
            self._progress_fn(message)
