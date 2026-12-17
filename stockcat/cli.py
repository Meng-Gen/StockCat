from __future__ import annotations

import argparse
import datetime
import json
import sys
from typing import Any

from stockcat.pipeline.batch_sync import (
    DEFAULT_CHECKPOINT_PATH,
    BatchSyncRunner,
    resolve_symbols,
)
from stockcat.pipeline.modern_sync import ModernSyncService, SUPPORTED_DATASETS


def _json_default(obj: Any) -> str:
    if isinstance(obj, (datetime.date, datetime.datetime)):
        return obj.isoformat()
    raise TypeError(f"Object of type {type(obj).__name__} is not JSON serializable")


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="stockcat",
        description="StockCat — Taiwan stock market data ingestion CLI.",
    )
    subparsers = parser.add_subparsers(dest="command", required=True)

    # ── sync (single dataset) ──────────────────────────────────────────────
    sync_parser = subparsers.add_parser(
        "sync",
        help="Fetch modern live data (ISIN, FinMind v4, TWSE/TPEx OpenAPI) and optionally store to SQLite/PostgreSQL.",
    )
    sync_parser.add_argument(
        "--dataset",
        required=True,
        choices=SUPPORTED_DATASETS,
        help="Dataset to fetch.",
    )
    sync_parser.add_argument(
        "--source",
        choices=("isin", "finmind", "openapi"),
        default=None,
        help="Upstream provider override (defaults to isin for stock_symbol, finmind for others).",
    )
    sync_parser.add_argument(
        "--symbol",
        action="append",
        dest="symbols",
        help="Stock symbol to fetch (repeatable, e.g. --symbol 2330 --symbol 2317).",
    )
    sync_parser.add_argument(
        "--start-date",
        default=None,
        help="Start date (YYYY-MM-DD) for historical FinMind queries (fallback when --incremental).",
    )
    sync_parser.add_argument(
        "--end-date",
        default=None,
        help="End date (YYYY-MM-DD) for historical FinMind queries.",
    )
    sync_parser.add_argument(
        "--incremental",
        action="store_true",
        help="Auto-detect start_date per symbol from the latest stmt_date stored in the database.",
    )
    sync_parser.add_argument(
        "--lookback-days",
        type=int,
        default=0,
        help="When --incremental is set, re-fetch this many days before latest stored stmt_date.",
    )
    sync_parser.add_argument(
        "--market",
        choices=("all", "twse", "tpex"),
        default="all",
        help="Market filter for ISIN / OpenAPI / stock_symbol queries.",
    )
    sync_parser.add_argument(
        "--common-stocks-only",
        action="store_true",
        help="Filter ISIN stock_symbol results to common stocks (cfi_code == 'ESVUFR').",
    )
    sync_parser.add_argument(
        "--cache-dir",
        default="./stockcat/data/cache",
        help="Directory for on-disk HTTP response cache.",
    )
    sync_parser.add_argument(
        "--no-cache",
        action="store_true",
        help="Disable HTTP disk cache for this run.",
    )
    sync_parser.add_argument(
        "--store",
        action="store_true",
        help="Persist fetched records into database (defaults to SQLite at ./stockcat/data/stockcat.db).",
    )
    sync_parser.add_argument(
        "--database",
        default=None,
        help="Database URL/path override (e.g. sqlite:///./stockcat/data/stockcat.db or postgresql://...).",
    )
    sync_parser.add_argument(
        "--json",
        action="store_true",
        dest="as_json",
        help="Print fetched records as JSON.",
    )
    sync_parser.add_argument(
        "--limit",
        type=int,
        default=None,
        help="Limit number of printed records (does not affect --store).",
    )

    # ── sync-batch (multi-dataset / watchlist / DB / resumable) ────────────
    batch_parser = subparsers.add_parser(
        "sync-batch",
        help="Run resumable, incremental batch sync across watchlists or DB symbols.",
    )
    batch_parser.add_argument(
        "--dataset",
        action="append",
        dest="datasets",
        required=True,
        choices=SUPPORTED_DATASETS + ("all",),
        help="Dataset to sync (repeatable, or 'all' for all 7 datasets).",
    )
    batch_parser.add_argument(
        "--source",
        choices=("isin", "finmind", "openapi"),
        default=None,
        help="Optional provider override.",
    )
    batch_parser.add_argument(
        "--symbol",
        action="append",
        dest="symbols",
        help="Explicit stock symbol (repeatable).",
    )
    batch_parser.add_argument(
        "--watchlist",
        default=None,
        help="Path to a text file containing stock symbols (newline/comma separated, # comments allowed).",
    )
    batch_parser.add_argument(
        "--from-db",
        action="store_true",
        help="Load active common stock symbols (cfi_code == 'ESVUFR') from the stock_symbol table.",
    )
    batch_parser.add_argument(
        "--max-symbols",
        type=int,
        default=None,
        help="Maximum number of symbols to process in this run.",
    )
    batch_parser.add_argument(
        "--start-date",
        default=None,
        help="Fallback start date (YYYY-MM-DD) for symbols not yet in the database.",
    )
    batch_parser.add_argument(
        "--end-date",
        default=None,
        help="Optional end date (YYYY-MM-DD).",
    )
    batch_parser.add_argument(
        "--incremental",
        action=argparse.BooleanOptionalAction,
        default=True,
        help="Auto-detect per-symbol start_date from the latest stored stmt_date (default: enabled).",
    )
    batch_parser.add_argument(
        "--lookback-days",
        type=int,
        default=0,
        help="Re-fetch this many days before the latest stored stmt_date (for restatements).",
    )
    batch_parser.add_argument(
        "--market",
        choices=("all", "twse", "tpex"),
        default="all",
        help="Market filter for ISIN / OpenAPI queries.",
    )
    batch_parser.add_argument(
        "--common-stocks-only",
        action="store_true",
        help="Filter ISIN stock_symbol results to common stocks (cfi_code == 'ESVUFR').",
    )
    batch_parser.add_argument(
        "--database",
        default=None,
        help="Database URL/path override (defaults to sqlite:///./stockcat/data/stockcat.db).",
    )
    batch_parser.add_argument(
        "--cache-dir",
        default="./stockcat/data/cache",
        help="Directory for on-disk HTTP response cache.",
    )
    batch_parser.add_argument(
        "--no-cache",
        action="store_true",
        help="Disable HTTP disk cache.",
    )
    batch_parser.add_argument(
        "--checkpoint",
        default=DEFAULT_CHECKPOINT_PATH,
        help="Path to JSON checkpoint file for resumable batch runs.",
    )
    batch_parser.add_argument(
        "--no-checkpoint",
        action="store_true",
        help="Disable checkpoint persistence.",
    )
    batch_parser.add_argument(
        "--reset-checkpoint",
        action="store_true",
        help="Delete existing checkpoint before starting.",
    )
    batch_parser.add_argument(
        "--dry-run",
        action="store_true",
        help="Fetch data without storing records to the database.",
    )
    batch_parser.add_argument(
        "--fail-fast",
        action="store_true",
        help="Abort immediately on the first symbol error instead of continuing.",
    )
    batch_parser.add_argument(
        "--json",
        action="store_true",
        dest="as_json",
        help="Print final batch report as JSON.",
    )
    return parser


def _expand_datasets(datasets: list[str]) -> list[str]:
    expanded: list[str] = []
    seen: set[str] = set()
    for ds in datasets:
        items = SUPPORTED_DATASETS if ds == "all" else (ds,)
        for item in items:
            if item not in seen:
                seen.add(item)
                expanded.append(item)
    return expanded


def main(argv: list[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)

    if args.command == "sync":
        cache_dir = None if args.no_cache else args.cache_dir
        with ModernSyncService(cache_dir=cache_dir, database_url=args.database) as service:
            feed = service.sync(
                args.dataset,
                source=args.source,
                symbols=args.symbols,
                start_date=args.start_date,
                end_date=args.end_date,
                incremental=args.incremental,
                lookback_days=args.lookback_days,
                market=args.market,
                common_stocks_only=args.common_stocks_only,
                use_cache=not args.no_cache,
                store=args.store,
            )

        rows = feed.get()
        display_rows = rows[: args.limit] if args.limit is not None else rows
        if args.as_json:
            print(json.dumps(display_rows, ensure_ascii=False, indent=2, default=_json_default))
        else:
            action = "Fetched and stored" if args.store else "Fetched"
            print(f"{action} {len(rows)} records for {args.dataset} ({type(feed).__name__}).")
            for row in display_rows[:5] if args.limit is None else display_rows:
                print(f"  {row}")
        return 0

    if args.command == "sync-batch":
        datasets = _expand_datasets(args.datasets)
        symbols = resolve_symbols(
            symbols=args.symbols,
            watchlist_path=args.watchlist,
            from_db=args.from_db,
            database_url=args.database,
            max_symbols=args.max_symbols,
        )
        cache_dir = None if args.no_cache else args.cache_dir
        checkpoint_path = None if args.no_checkpoint else args.checkpoint
        progress_fn = None if args.as_json else print

        with ModernSyncService(cache_dir=cache_dir, database_url=args.database) as service:
            runner = BatchSyncRunner(
                service,
                database_url=args.database,
                checkpoint_path=checkpoint_path,
                progress_fn=progress_fn,
            )
            report = runner.run(
                datasets,
                symbols=symbols,
                source=args.source,
                start_date=args.start_date,
                end_date=args.end_date,
                incremental=args.incremental,
                lookback_days=args.lookback_days,
                market=args.market,
                common_stocks_only=args.common_stocks_only,
                store=not args.dry_run,
                use_cache=not args.no_cache,
                resume=not args.no_checkpoint,
                reset_checkpoint=args.reset_checkpoint,
                fail_fast=args.fail_fast,
            )

        if args.as_json:
            print(json.dumps(report.to_dict(), ensure_ascii=False, indent=2))
        else:
            print(
                f"Batch sync finished: completed={report.completed_count}, "
                f"skipped={report.skipped_count}, failed={report.failed_count}, "
                f"records_stored={report.records_stored}, rate_limited={report.rate_limited}"
            )

        if report.rate_limited:
            return 2
        if report.failed_count > 0:
            return 1
        return 0

    parser.print_help()
    return 1


if __name__ == "__main__":
    sys.exit(main())
