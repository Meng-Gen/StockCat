from __future__ import annotations

import argparse
import datetime
import json
import sys
from typing import Any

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
        help="Start date (YYYY-MM-DD) for historical FinMind queries.",
    )
    sync_parser.add_argument(
        "--end-date",
        default=None,
        help="End date (YYYY-MM-DD) for historical FinMind queries.",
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
    return parser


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

    parser.print_help()
    return 1


if __name__ == "__main__":
    sys.exit(main())
