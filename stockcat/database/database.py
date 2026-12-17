#-*- coding: utf-8 -*-

import os

from stockcat.database.postgres_database import PostgresDatabase

DEFAULT_CONNECTION_STRING = "dbname='stockcat' user='stockcat' host='localhost' password='stockcat'"


class Database():
    def __init__(self, connection_string=None):
        dsn = connection_string or os.environ.get("DATABASE_URL") or DEFAULT_CONNECTION_STRING
        self.impl = PostgresDatabase(dsn)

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
