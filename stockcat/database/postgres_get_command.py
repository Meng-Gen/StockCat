#-*- coding: utf-8 -*-

import psycopg2

class PostgresGetCommnad():
    def __init__(self, connection_string):
        self.connection_string = connection_string

    def get_stock_symbol_list(self):
        connection = psycopg2.connect(self.connection_string)
        cursor = connection.cursor()
        cursor.execute("select stock_symbol, listing_date from stock_symbol where release_date in (select max(release_date) from stock_symbol) and cfi_code = 'ESVUFR'")
        records = cursor.fetchall()
        connection.commit()
        connection.close()
        return [{ 'stock_symbol' : record[0], 'listing_date' : record[1] } for record in records]

    def get_capital_increase_by_cash(self, stock_symbol):
        connection = psycopg2.connect(self.connection_string)
        cursor = connection.cursor()
        entry = { 'stock_symbol' : stock_symbol }
        cursor.execute(u"select stock_symbol, stmt_date, value from capital_increase_history where release_date in (select max(release_date) from capital_increase_history) and stock_symbol = %(stock_symbol)s and account = '現金增資' order by stmt_date", entry)
        records = cursor.fetchall()
        connection.commit()
        connection.close()
        return records

    def get_capital_increase_by_earnings(self, stock_symbol):
        connection = psycopg2.connect(self.connection_string)
        cursor = connection.cursor()
        entry = { 'stock_symbol' : stock_symbol }
        cursor.execute(u"select stock_symbol, stmt_date, value from capital_increase_history where release_date in (select max(release_date) from capital_increase_history) and stock_symbol = %(stock_symbol)s and account = '盈餘轉增資' order by stmt_date", entry)
        records = cursor.fetchall()
        connection.commit()
        connection.close()
        return records

    def get_capital_increase_by_surplus(self, stock_symbol):
        connection = psycopg2.connect(self.connection_string)
        cursor = connection.cursor()
        entry = { 'stock_symbol' : stock_symbol }
        cursor.execute(u"select stock_symbol, stmt_date, value from capital_increase_history where release_date in (select max(release_date) from capital_increase_history) and stock_symbol = %(stock_symbol)s and account = '公積及其他' order by stmt_date", entry)
        records = cursor.fetchall()
        connection.commit()
        connection.close()
        return records

    _DATE_COLUMN_BY_TABLE = {
        'balance_sheet': 'stmt_date',
        'income_statement': 'stmt_date',
        'cash_flow': 'stmt_date',
        'operating_revenue': 'stmt_date',
        'capital_increase_history': 'stmt_date',
        'dividend_policy': 'stmt_date',
        'daily_price': 'trade_date',
        'weekly_price': 'trade_date',
        'valuation': 'trade_date',
    }

    def get_latest_stmt_date(self, table, stock_symbol):
        date_col = self._DATE_COLUMN_BY_TABLE.get(table)
        if date_col is None:
            raise ValueError(f"Unknown time-series table: {table!r}")
        connection = psycopg2.connect(self.connection_string)
        cursor = connection.cursor()
        cursor.execute(
            f"SELECT MAX({date_col}) FROM {table} WHERE stock_symbol = %(stock_symbol)s",
            {'stock_symbol': stock_symbol},
        )
        row = cursor.fetchone()
        connection.commit()
        cursor.close()
        connection.close()
        return row[0] if row else None

    def get_latest_stmt_dates(self, table):
        date_col = self._DATE_COLUMN_BY_TABLE.get(table)
        if date_col is None:
            raise ValueError(f"Unknown time-series table: {table!r}")
        connection = psycopg2.connect(self.connection_string)
        cursor = connection.cursor()
        cursor.execute(f"SELECT stock_symbol, MAX({date_col}) FROM {table} GROUP BY stock_symbol")
        rows = cursor.fetchall()
        connection.commit()
        cursor.close()
        connection.close()
        return {symbol: dt for symbol, dt in rows if dt is not None}