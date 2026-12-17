from __future__ import annotations

import datetime
import sqlite3
from contextlib import contextmanager
from pathlib import Path
from typing import Any, Iterator

from stockcat.database.database_error import NoEntryDatabaseError, NoTableDatabaseError

DEFAULT_SQLITE_PATH = "./stockcat/data/stockcat.db"

_EAV_TABLES: dict[str, str] = {
    "BalanceSheetFeed": "balance_sheet",
    "IncomeStatementFeed": "income_statement",
    "CashFlowFeed": "cash_flow",
    "OperatingRevenueFeed": "operating_revenue",
    "CapitalIncreaseHistoryFeed": "capital_increase_history",
    "DividendPolicyFeed": "dividend_policy",
}

_DATE_COLUMN_BY_TABLE: dict[str, str] = {
    **{table: "stmt_date" for table in _EAV_TABLES.values()},
    "daily_price": "trade_date",
    "weekly_price": "trade_date",
    "valuation": "trade_date",
}

ALL_TABLES = ("stock_symbol",) + tuple(_EAV_TABLES.values()) + ("daily_price", "weekly_price", "valuation")

_FALLBACK_SCHEMA_SQL = """
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS stock_symbol (
  creation_dt TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  release_date TEXT NOT NULL,
  stock_symbol TEXT NOT NULL,
  stock_name TEXT,
  isin_code TEXT,
  listing_date TEXT,
  market_category TEXT,
  industry_category TEXT,
  cfi_code TEXT,
  CONSTRAINT stock_symbol_unique_key UNIQUE (release_date, stock_symbol)
);
CREATE INDEX IF NOT EXISTS idx_stock_symbol_release_cfi
  ON stock_symbol (release_date, cfi_code, stock_symbol);

CREATE TABLE IF NOT EXISTS daily_price (
  creation_dt TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  trade_date TEXT NOT NULL,
  stock_symbol TEXT NOT NULL,
  open_price REAL,
  high_price REAL,
  low_price REAL,
  close_price REAL,
  volume REAL,
  turnover REAL,
  spread REAL,
  CONSTRAINT daily_price_unique_key UNIQUE (trade_date, stock_symbol)
);
CREATE INDEX IF NOT EXISTS idx_daily_price_symbol_date
  ON daily_price (stock_symbol, trade_date);

CREATE TABLE IF NOT EXISTS weekly_price (
  creation_dt TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  week_date TEXT NOT NULL,
  trade_date TEXT NOT NULL,
  stock_symbol TEXT NOT NULL,
  open_price REAL,
  high_price REAL,
  low_price REAL,
  close_price REAL,
  volume REAL,
  turnover REAL,
  spread REAL,
  CONSTRAINT weekly_price_unique_key UNIQUE (week_date, stock_symbol)
);
CREATE INDEX IF NOT EXISTS idx_weekly_price_symbol_date
  ON weekly_price (stock_symbol, week_date);

CREATE TABLE IF NOT EXISTS valuation (
  creation_dt TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  week_date TEXT NOT NULL,
  trade_date TEXT NOT NULL,
  stock_symbol TEXT NOT NULL,
  pe_ratio REAL,
  pb_ratio REAL,
  dividend_yield REAL,
  CONSTRAINT valuation_unique_key UNIQUE (week_date, stock_symbol)
);
CREATE INDEX IF NOT EXISTS idx_valuation_symbol_date
  ON valuation (stock_symbol, week_date);
""" + "\n".join(
    f"""
CREATE TABLE IF NOT EXISTS {table} (
  creation_dt TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  release_date TEXT NOT NULL,
  stock_symbol TEXT NOT NULL,
  stmt_date TEXT NOT NULL,
  account TEXT NOT NULL,
  account_order INTEGER NOT NULL,
  value REAL,
  CONSTRAINT {table}_unique_key UNIQUE (release_date, stock_symbol, stmt_date, account, account_order)
);
CREATE INDEX IF NOT EXISTS idx_{table}_symbol_date
  ON {table} (stock_symbol, stmt_date);
"""
    for table in _EAV_TABLES.values()
)


def parse_sqlite_path(dsn: str | Path) -> str:
    """Convert a sqlite:/// URI or filesystem path into a sqlite3.connect path."""
    text = str(dsn).strip()
    if text in (":memory:", "sqlite:///:memory:"):
        return ":memory:"
    if text.startswith("sqlite:///"):
        return text[len("sqlite:///") :]
    if text.startswith("sqlite://"):
        return text[len("sqlite://") :]
    return text


def _serialize_date(value: Any) -> str | None:
    if value is None:
        return None
    if isinstance(value, datetime.datetime):
        return value.date().isoformat()
    if isinstance(value, datetime.date):
        return value.isoformat()
    return str(value)


def _deserialize_date(value: str | None) -> datetime.date | None:
    if not value:
        return None
    return datetime.date.fromisoformat(value[:10])


def _resolve_week_date(entry: dict[str, Any]) -> str | None:
    if entry.get("week_date") is not None:
        return _serialize_date(entry["week_date"])
    trade = entry.get("trade_date")
    if isinstance(trade, datetime.datetime):
        d = trade.date()
    elif isinstance(trade, datetime.date):
        d = trade
    elif isinstance(trade, str) and trade:
        d = datetime.date.fromisoformat(trade[:10])
    else:
        return None
    return (d - datetime.timedelta(days=d.weekday())).isoformat()


def _load_schema_sql() -> str:
    repo_sql = Path(__file__).resolve().parents[2] / "database" / "sqlite" / "init.sql"
    if repo_sql.is_file():
        return repo_sql.read_text(encoding="utf-8")
    return _FALLBACK_SCHEMA_SQL


class SqliteDatabase:
    """Embedded SQLite backend for StockCat (zero-server default).

    - Auto-creates parent directories and initializes all 7 tables on startup.
    - Uses WAL journal mode for file-backed databases.
    - Performs batched ``INSERT ... ON CONFLICT DO UPDATE`` upserts inside a
      single transaction per ``store(feed)`` call.
    """

    def __init__(self, connection_string: str | Path = DEFAULT_SQLITE_PATH) -> None:
        self.db_path = parse_sqlite_path(connection_string)
        self._is_memory = self.db_path == ":memory:"
        self._persistent_conn: sqlite3.Connection | None = None

        if not self._is_memory:
            Path(self.db_path).parent.mkdir(parents=True, exist_ok=True)
        else:
            self._persistent_conn = sqlite3.connect(":memory:")

        self.init_schema()

    def close(self) -> None:
        if self._persistent_conn is not None:
            self._persistent_conn.close()
            self._persistent_conn = None

    def __enter__(self) -> SqliteDatabase:
        return self

    def __exit__(self, exc_type: Any, exc: Any, tb: Any) -> None:
        self.close()

    @contextmanager
    def _connect(self) -> Iterator[sqlite3.Connection]:
        if self._is_memory:
            if self._persistent_conn is None:
                self._persistent_conn = sqlite3.connect(":memory:")
            conn = self._persistent_conn
            try:
                yield conn
                conn.commit()
            except Exception:
                conn.rollback()
                raise
        else:
            conn = sqlite3.connect(self.db_path, timeout=30.0)
            try:
                conn.execute("PRAGMA busy_timeout = 5000")
                conn.execute("PRAGMA foreign_keys = ON")
                yield conn
                conn.commit()
            except Exception:
                conn.rollback()
                raise
            finally:
                conn.close()

    def init_schema(self) -> None:
        schema_sql = _load_schema_sql()
        with self._connect() as conn:
            conn.executescript(schema_sql)

    def store(self, feed: Any) -> int:
        """Upsert all entries in a StockCat Feed in a single batched transaction."""
        feed_name = feed.__class__.__name__
        entries = list(feed.get())
        if not entries:
            return 0

        if feed_name == "StockSymbolFeed":
            sql = (
                "INSERT INTO stock_symbol ("
                "release_date, stock_symbol, stock_name, isin_code, listing_date, "
                "market_category, industry_category, cfi_code"
                ") VALUES ("
                ":release_date, :stock_symbol, :stock_name, :isin_code, :listing_date, "
                ":market_category, :industry_category, :cfi_code"
                ") ON CONFLICT(release_date, stock_symbol) DO UPDATE SET "
                "stock_name = excluded.stock_name, "
                "isin_code = excluded.isin_code, "
                "listing_date = excluded.listing_date, "
                "market_category = excluded.market_category, "
                "industry_category = excluded.industry_category, "
                "cfi_code = excluded.cfi_code"
            )
            params = [
                {
                    "release_date": _serialize_date(e["release_date"]),
                    "stock_symbol": e["stock_symbol"],
                    "stock_name": e.get("stock_name"),
                    "isin_code": e.get("isin_code"),
                    "listing_date": _serialize_date(e.get("listing_date")),
                    "market_category": e.get("market_category"),
                    "industry_category": e.get("industry_category"),
                    "cfi_code": e.get("cfi_code"),
                }
                for e in entries
            ]
        elif feed_name == "DailyPriceFeed":
            sql = (
                "INSERT INTO daily_price ("
                "trade_date, stock_symbol, open_price, high_price, low_price, "
                "close_price, volume, turnover, spread"
                ") VALUES ("
                ":trade_date, :stock_symbol, :open_price, :high_price, :low_price, "
                ":close_price, :volume, :turnover, :spread"
                ") ON CONFLICT(trade_date, stock_symbol) DO UPDATE SET "
                "open_price = excluded.open_price, "
                "high_price = excluded.high_price, "
                "low_price = excluded.low_price, "
                "close_price = excluded.close_price, "
                "volume = excluded.volume, "
                "turnover = excluded.turnover, "
                "spread = excluded.spread"
            )
            params = [
                {
                    "trade_date": _serialize_date(e["trade_date"]),
                    "stock_symbol": e["stock_symbol"],
                    "open_price": e.get("open_price"),
                    "high_price": e.get("high_price"),
                    "low_price": e.get("low_price"),
                    "close_price": e.get("close_price"),
                    "volume": e.get("volume"),
                    "turnover": e.get("turnover"),
                    "spread": e.get("spread"),
                }
                for e in entries
            ]
        elif feed_name == "WeeklyPriceFeed":
            sql = (
                "INSERT INTO weekly_price ("
                "week_date, trade_date, stock_symbol, open_price, high_price, low_price, "
                "close_price, volume, turnover, spread"
                ") VALUES ("
                ":week_date, :trade_date, :stock_symbol, :open_price, :high_price, :low_price, "
                ":close_price, :volume, :turnover, :spread"
                ") ON CONFLICT(week_date, stock_symbol) DO UPDATE SET "
                "trade_date = excluded.trade_date, "
                "open_price = excluded.open_price, "
                "high_price = excluded.high_price, "
                "low_price = excluded.low_price, "
                "close_price = excluded.close_price, "
                "volume = excluded.volume, "
                "turnover = excluded.turnover, "
                "spread = excluded.spread"
            )
            params = [
                {
                    "week_date": _resolve_week_date(e),
                    "trade_date": _serialize_date(e["trade_date"]),
                    "stock_symbol": e["stock_symbol"],
                    "open_price": e.get("open_price"),
                    "high_price": e.get("high_price"),
                    "low_price": e.get("low_price"),
                    "close_price": e.get("close_price"),
                    "volume": e.get("volume"),
                    "turnover": e.get("turnover"),
                    "spread": e.get("spread"),
                }
                for e in entries
            ]
        elif feed_name == "ValuationFeed":
            sql = (
                "INSERT INTO valuation ("
                "week_date, trade_date, stock_symbol, pe_ratio, pb_ratio, dividend_yield"
                ") VALUES ("
                ":week_date, :trade_date, :stock_symbol, :pe_ratio, :pb_ratio, :dividend_yield"
                ") ON CONFLICT(week_date, stock_symbol) DO UPDATE SET "
                "trade_date = excluded.trade_date, "
                "pe_ratio = excluded.pe_ratio, "
                "pb_ratio = excluded.pb_ratio, "
                "dividend_yield = excluded.dividend_yield "
                "WHERE excluded.trade_date >= valuation.trade_date"
            )
            params = [
                {
                    "week_date": _resolve_week_date(e),
                    "trade_date": _serialize_date(e["trade_date"]),
                    "stock_symbol": e["stock_symbol"],
                    "pe_ratio": e.get("pe_ratio"),
                    "pb_ratio": e.get("pb_ratio"),
                    "dividend_yield": e.get("dividend_yield"),
                }
                for e in entries
            ]
        elif feed_name in _EAV_TABLES:
            table = _EAV_TABLES[feed_name]
            sql = (
                f"INSERT INTO {table} ("
                "release_date, stock_symbol, stmt_date, account, account_order, value"
                ") VALUES ("
                ":release_date, :stock_symbol, :stmt_date, :account, :account_order, :value"
                ") ON CONFLICT(release_date, stock_symbol, stmt_date, account, account_order) "
                "DO UPDATE SET value = excluded.value"
            )
            params = [
                {
                    "release_date": _serialize_date(e["release_date"]),
                    "stock_symbol": e["stock_symbol"],
                    "stmt_date": _serialize_date(e["stmt_date"]),
                    "account": e["account"],
                    "account_order": int(e["account_order"]),
                    "value": e.get("value"),
                }
                for e in entries
            ]
        else:
            raise KeyError(f"Unsupported feed class: {feed_name}")

        with self._connect() as conn:
            conn.executemany(sql, params)
        return len(params)

    def get_stock_symbol_list(self) -> list[dict[str, Any]]:
        sql = (
            "SELECT stock_symbol, listing_date FROM stock_symbol "
            "WHERE release_date = (SELECT MAX(release_date) FROM stock_symbol) "
            "AND cfi_code = 'ESVUFR' "
            "ORDER BY stock_symbol"
        )
        with self._connect() as conn:
            rows = conn.execute(sql).fetchall()
        return [
            {"stock_symbol": row[0], "listing_date": _deserialize_date(row[1])}
            for row in rows
        ]

    def get_stock_profile(self, stock_symbol: str) -> dict[str, Any] | None:
        """Return the latest stock_symbol metadata row for a single symbol."""
        sql = (
            "SELECT release_date, stock_symbol, stock_name, isin_code, listing_date, "
            "market_category, industry_category, cfi_code "
            "FROM stock_symbol WHERE stock_symbol = ? "
            "ORDER BY release_date DESC LIMIT 1"
        )
        with self._connect() as conn:
            row = conn.execute(sql, (stock_symbol,)).fetchone()
        if not row:
            return None
        return {
            "release_date": _deserialize_date(row[0]),
            "stock_symbol": row[1],
            "stock_name": row[2],
            "isin_code": row[3],
            "listing_date": _deserialize_date(row[4]),
            "market_category": row[5],
            "industry_category": row[6],
            "cfi_code": row[7],
        }

    def get_stored_symbols(self) -> list[str]:
        """Return sorted unique stock symbols present in any financial or symbol table."""
        unions = " UNION ".join(f"SELECT DISTINCT stock_symbol FROM {table}" for table in ALL_TABLES)
        sql = f"SELECT DISTINCT stock_symbol FROM ({unions}) ORDER BY stock_symbol"
        with self._connect() as conn:
            rows = conn.execute(sql).fetchall()
        return [row[0] for row in rows if row[0]]

    def get_capital_increase_by_cash(self, stock_symbol: str) -> list[tuple[str, datetime.date | None, float | None]]:
        return self._get_capital_increase(stock_symbol, "現金增資")

    def get_capital_increase_by_earnings(self, stock_symbol: str) -> list[tuple[str, datetime.date | None, float | None]]:
        return self._get_capital_increase(stock_symbol, "盈餘轉增資")

    def get_capital_increase_by_surplus(self, stock_symbol: str) -> list[tuple[str, datetime.date | None, float | None]]:
        return self._get_capital_increase(stock_symbol, "公積及其他")

    def _get_capital_increase(
        self,
        stock_symbol: str,
        account: str,
    ) -> list[tuple[str, datetime.date | None, float | None]]:
        sql = (
            "SELECT stock_symbol, stmt_date, value FROM capital_increase_history "
            "WHERE release_date = (SELECT MAX(release_date) FROM capital_increase_history) "
            "AND stock_symbol = ? AND account = ? "
            "ORDER BY stmt_date"
        )
        with self._connect() as conn:
            rows = conn.execute(sql, (stock_symbol, account)).fetchall()
        return [(row[0], _deserialize_date(row[1]), row[2]) for row in rows]

    def get_latest_stmt_date(self, table: str, stock_symbol: str) -> datetime.date | None:
        """Return the latest stored stmt_date/trade_date for a given table and symbol."""
        date_col = _DATE_COLUMN_BY_TABLE.get(table)
        if date_col is None:
            raise ValueError(f"Unknown time-series table: {table!r}")
        sql = f"SELECT MAX({date_col}) FROM {table} WHERE stock_symbol = ?"
        with self._connect() as conn:
            row = conn.execute(sql, (stock_symbol,)).fetchone()
        return _deserialize_date(row[0]) if row and row[0] else None

    def get_latest_stmt_dates(self, table: str) -> dict[str, datetime.date]:
        """Return a mapping of stock_symbol -> latest stmt_date/trade_date for a table."""
        date_col = _DATE_COLUMN_BY_TABLE.get(table)
        if date_col is None:
            raise ValueError(f"Unknown time-series table: {table!r}")
        sql = f"SELECT stock_symbol, MAX({date_col}) FROM {table} GROUP BY stock_symbol"
        with self._connect() as conn:
            rows = conn.execute(sql).fetchall()
        result: dict[str, datetime.date] = {}
        for symbol, raw_date in rows:
            parsed = _deserialize_date(raw_date)
            if parsed is not None:
                result[symbol] = parsed
        return result

    def query_daily_price(
        self,
        stock_symbol: str,
        *,
        limit: int | None = None,
    ) -> list[dict[str, Any]]:
        """Query daily OHLCV rows ordered newest-first for a stock symbol."""
        sql = (
            "SELECT trade_date, stock_symbol, open_price, high_price, low_price, "
            "close_price, volume, turnover, spread "
            "FROM daily_price WHERE stock_symbol = ? ORDER BY trade_date DESC"
        )
        args: list[Any] = [stock_symbol]
        if limit is not None:
            sql += " LIMIT ?"
            args.append(limit)
        with self._connect() as conn:
            rows = conn.execute(sql, args).fetchall()
        return [
            {
                "trade_date": _deserialize_date(r[0]),
                "stock_symbol": r[1],
                "open_price": r[2],
                "high_price": r[3],
                "low_price": r[4],
                "close_price": r[5],
                "volume": r[6],
                "turnover": r[7],
                "spread": r[8],
            }
            for r in rows
        ]

    def query_weekly_price(
        self,
        stock_symbol: str,
        *,
        limit: int | None = None,
    ) -> list[dict[str, Any]]:
        """Query weekly OHLCV rows ordered newest-first for a stock symbol."""
        sql = (
            "SELECT week_date, trade_date, stock_symbol, open_price, high_price, low_price, "
            "close_price, volume, turnover, spread "
            "FROM weekly_price WHERE stock_symbol = ? ORDER BY week_date DESC, trade_date DESC"
        )
        args: list[Any] = [stock_symbol]
        if limit is not None:
            sql += " LIMIT ?"
            args.append(limit)
        with self._connect() as conn:
            rows = conn.execute(sql, args).fetchall()
        return [
            {
                "week_date": _deserialize_date(r[0]),
                "trade_date": _deserialize_date(r[1]),
                "stock_symbol": r[2],
                "open_price": r[3],
                "high_price": r[4],
                "low_price": r[5],
                "close_price": r[6],
                "volume": r[7],
                "turnover": r[8],
                "spread": r[9],
            }
            for r in rows
        ]

    def query_valuation(
        self,
        stock_symbol: str,
        *,
        limit: int | None = None,
    ) -> list[dict[str, Any]]:
        """Query weekly P/E, P/B, and dividend yield rows ordered newest-first."""
        sql = (
            "SELECT week_date, trade_date, stock_symbol, pe_ratio, pb_ratio, dividend_yield "
            "FROM valuation WHERE stock_symbol = ? ORDER BY week_date DESC, trade_date DESC"
        )
        args: list[Any] = [stock_symbol]
        if limit is not None:
            sql += " LIMIT ?"
            args.append(limit)
        with self._connect() as conn:
            rows = conn.execute(sql, args).fetchall()
        return [
            {
                "week_date": _deserialize_date(r[0]),
                "trade_date": _deserialize_date(r[1]),
                "stock_symbol": r[2],
                "pe_ratio": r[3],
                "pb_ratio": r[4],
                "dividend_yield": r[5],
            }
            for r in rows
        ]

    def query_eav(
        self,
        table: str,
        *,
        stock_symbol: str | None = None,
        limit: int | None = None,
    ) -> list[dict[str, Any]]:
        """Query an EAV financial table and return normalized dicts."""
        if table not in _EAV_TABLES.values():
            raise ValueError(f"Unknown EAV table: {table!r}")
        sql = (
            f"SELECT release_date, stock_symbol, stmt_date, account, account_order, value "
            f"FROM {table}"
        )
        args: list[Any] = []
        if stock_symbol is not None:
            sql += " WHERE stock_symbol = ?"
            args.append(stock_symbol)
        sql += " ORDER BY stmt_date DESC, account_order ASC"
        if limit is not None:
            sql += " LIMIT ?"
            args.append(limit)

        with self._connect() as conn:
            rows = conn.execute(sql, args).fetchall()
        return [
            {
                "release_date": _deserialize_date(r[0]),
                "stock_symbol": r[1],
                "stmt_date": _deserialize_date(r[2]),
                "account": r[3],
                "account_order": r[4],
                "value": r[5],
            }
            for r in rows
        ]

    def check_connection(self) -> None:
        with self._connect() as conn:
            conn.execute("SELECT 1")

    def check_table_existed(self, table: str) -> None:
        with self._connect() as conn:
            rows = conn.execute(
                "SELECT name FROM sqlite_master WHERE type = 'table'"
            ).fetchall()
        tables = {row[0] for row in rows}
        if table not in tables:
            raise NoTableDatabaseError({"table": table})

    def check_entry_existed(self, entry: dict[str, Any]) -> None:
        table = entry.get("table")
        if table not in ALL_TABLES:
            raise ValueError(f"Invalid table: {table!r}")

        keys = sorted(entry.keys())
        if keys == ["stmt_date", "stock_symbol", "table"]:
            sql = f"SELECT COUNT(1) FROM {table} WHERE stock_symbol = ? AND stmt_date = ?"
            params = (entry["stock_symbol"], _serialize_date(entry["stmt_date"]))
        elif keys == ["stock_symbol", "table"]:
            sql = f"SELECT COUNT(1) FROM {table} WHERE stock_symbol = ?"
            params = (entry["stock_symbol"],)
        elif keys == ["cfi_code", "market_category", "table"]:
            sql = f"SELECT COUNT(1) FROM {table} WHERE market_category = ? AND cfi_code = ?"
            params = (entry["market_category"], entry["cfi_code"])
        else:
            raise ValueError(f"Unsupported entry filter keys: {keys}")

        with self._connect() as conn:
            (count,) = conn.execute(sql, params).fetchone()
        if count == 0:
            raise NoEntryDatabaseError(entry)
