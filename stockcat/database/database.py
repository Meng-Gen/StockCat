#-*- coding: utf-8 -*-

import os

from stockcat.database.sqlite_database import DEFAULT_SQLITE_PATH, SqliteDatabase

DEFAULT_DATABASE_URL = f"sqlite:///{DEFAULT_SQLITE_PATH}"


def _is_postgres_dsn(dsn: str) -> bool:
    lowered = dsn.strip().lower()
    return (
        lowered.startswith("postgresql://")
        or lowered.startswith("postgres://")
        or "dbname=" in lowered
    )


class Database():
    def __init__(self, connection_string=None):
        dsn = connection_string or os.environ.get("DATABASE_URL") or DEFAULT_DATABASE_URL
        self.connection_string = dsn
        if _is_postgres_dsn(dsn):
            from stockcat.database.postgres_database import PostgresDatabase

            self.impl = PostgresDatabase(dsn)
        else:
            self.impl = SqliteDatabase(dsn)

    def close(self):
        if hasattr(self.impl, "close"):
            self.impl.close()

    def __enter__(self):
        return self

    def __exit__(self, exc_type, exc, tb):
        self.close()

    def store(self, feed):
        return self.impl.store(feed)

    def get_stock_symbol_list(self):
        return self.impl.get_stock_symbol_list()

    def get_capital_increase_by_cash(self, stock_symbol):
        return self.impl.get_capital_increase_by_cash(stock_symbol)

    def get_capital_increase_by_earnings(self, stock_symbol):
        return self.impl.get_capital_increase_by_earnings(stock_symbol)

    def get_capital_increase_by_surplus(self, stock_symbol):
        return self.impl.get_capital_increase_by_surplus(stock_symbol)

    def get_latest_stmt_date(self, table, stock_symbol):
        return self.impl.get_latest_stmt_date(table, stock_symbol)

    def get_latest_stmt_dates(self, table):
        return self.impl.get_latest_stmt_dates(table)

    def query_eav(self, table, *, stock_symbol=None, limit=None):
        return self.impl.query_eav(table, stock_symbol=stock_symbol, limit=limit)

    def get_stock_profile(self, stock_symbol):
        return self.impl.get_stock_profile(stock_symbol)

    def get_stored_symbols(self):
        return self.impl.get_stored_symbols()

    def query_daily_price(self, stock_symbol, *, limit=None):
        return self.impl.query_daily_price(stock_symbol, limit=limit)

    def query_weekly_price(self, stock_symbol, *, limit=None):
        return self.impl.query_weekly_price(stock_symbol, limit=limit)

    def query_valuation(self, stock_symbol, *, limit=None):
        return self.impl.query_valuation(stock_symbol, limit=limit)
