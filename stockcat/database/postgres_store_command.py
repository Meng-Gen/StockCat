#-*- coding: utf-8 -*-

import psycopg2

class PostgresStoreCommand():
    def __init__(self, connection_string):
        self.connection_string = connection_string
        self.operation_map = {
            'StockSymbolFeed' : (
                'INSERT INTO stock_symbol(release_date,stock_symbol,stock_name,isin_code,listing_date,market_category,industry_category,cfi_code) '
                'VALUES (%(release_date)s, %(stock_symbol)s, %(stock_name)s, %(isin_code)s, %(listing_date)s, %(market_category)s, %(industry_category)s, %(cfi_code)s) '
                'ON CONFLICT (release_date, stock_symbol) DO UPDATE SET '
                'stock_name = EXCLUDED.stock_name, isin_code = EXCLUDED.isin_code, listing_date = EXCLUDED.listing_date, '
                'market_category = EXCLUDED.market_category, industry_category = EXCLUDED.industry_category, cfi_code = EXCLUDED.cfi_code'
            ),
            'BalanceSheetFeed' : (
                'INSERT INTO balance_sheet(release_date,stock_symbol,stmt_date,account,account_order,value) '
                'VALUES (%(release_date)s, %(stock_symbol)s, %(stmt_date)s, %(account)s, %(account_order)s, %(value)s) '
                'ON CONFLICT (release_date, stock_symbol, stmt_date, account, account_order) DO UPDATE SET value = EXCLUDED.value'
            ),
            'IncomeStatementFeed' : (
                'INSERT INTO income_statement(release_date,stock_symbol,stmt_date,account,account_order,value) '
                'VALUES (%(release_date)s, %(stock_symbol)s, %(stmt_date)s, %(account)s, %(account_order)s, %(value)s) '
                'ON CONFLICT (release_date, stock_symbol, stmt_date, account, account_order) DO UPDATE SET value = EXCLUDED.value'
            ),
            'CashFlowFeed' : (
                'INSERT INTO cash_flow(release_date,stock_symbol,stmt_date,account,account_order,value) '
                'VALUES (%(release_date)s, %(stock_symbol)s, %(stmt_date)s, %(account)s, %(account_order)s, %(value)s) '
                'ON CONFLICT (release_date, stock_symbol, stmt_date, account, account_order) DO UPDATE SET value = EXCLUDED.value'
            ),
            'OperatingRevenueFeed' : (
                'INSERT INTO operating_revenue(release_date,stock_symbol,stmt_date,account,account_order,value) '
                'VALUES (%(release_date)s, %(stock_symbol)s, %(stmt_date)s, %(account)s, %(account_order)s, %(value)s) '
                'ON CONFLICT (release_date, stock_symbol, stmt_date, account, account_order) DO UPDATE SET value = EXCLUDED.value'
            ),
            'CapitalIncreaseHistoryFeed' : (
                'INSERT INTO capital_increase_history(release_date,stock_symbol,stmt_date,account,account_order,value) '
                'VALUES (%(release_date)s, %(stock_symbol)s, %(stmt_date)s, %(account)s, %(account_order)s, %(value)s) '
                'ON CONFLICT (release_date, stock_symbol, stmt_date, account, account_order) DO UPDATE SET value = EXCLUDED.value'
            ),
            'DividendPolicyFeed' : (
                'INSERT INTO dividend_policy(release_date,stock_symbol,stmt_date,account,account_order,value) '
                'VALUES (%(release_date)s, %(stock_symbol)s, %(stmt_date)s, %(account)s, %(account_order)s, %(value)s) '
                'ON CONFLICT (release_date, stock_symbol, stmt_date, account, account_order) DO UPDATE SET value = EXCLUDED.value'
            ),
            'DailyPriceFeed' : (
                'INSERT INTO daily_price(trade_date,stock_symbol,open_price,high_price,low_price,close_price,volume,turnover,spread) '
                'VALUES (%(trade_date)s, %(stock_symbol)s, %(open_price)s, %(high_price)s, %(low_price)s, %(close_price)s, %(volume)s, %(turnover)s, %(spread)s) '
                'ON CONFLICT (trade_date, stock_symbol) DO UPDATE SET '
                'open_price = EXCLUDED.open_price, high_price = EXCLUDED.high_price, low_price = EXCLUDED.low_price, '
                'close_price = EXCLUDED.close_price, volume = EXCLUDED.volume, turnover = EXCLUDED.turnover, spread = EXCLUDED.spread'
            ),
            'WeeklyPriceFeed' : (
                'INSERT INTO weekly_price(week_date,trade_date,stock_symbol,open_price,high_price,low_price,close_price,volume,turnover,spread) '
                'VALUES (%(week_date)s, %(trade_date)s, %(stock_symbol)s, %(open_price)s, %(high_price)s, %(low_price)s, %(close_price)s, %(volume)s, %(turnover)s, %(spread)s) '
                'ON CONFLICT (week_date, stock_symbol) DO UPDATE SET '
                'trade_date = EXCLUDED.trade_date, open_price = EXCLUDED.open_price, high_price = EXCLUDED.high_price, '
                'low_price = EXCLUDED.low_price, close_price = EXCLUDED.close_price, volume = EXCLUDED.volume, '
                'turnover = EXCLUDED.turnover, spread = EXCLUDED.spread'
            ),
            'ValuationFeed' : (
                'INSERT INTO valuation(week_date,trade_date,stock_symbol,pe_ratio,pb_ratio,dividend_yield) '
                'VALUES (%(week_date)s, %(trade_date)s, %(stock_symbol)s, %(pe_ratio)s, %(pb_ratio)s, %(dividend_yield)s) '
                'ON CONFLICT (week_date, stock_symbol) DO UPDATE SET '
                'trade_date = EXCLUDED.trade_date, pe_ratio = EXCLUDED.pe_ratio, pb_ratio = EXCLUDED.pb_ratio, dividend_yield = EXCLUDED.dividend_yield'
            ),
        }

    def store(self, feed):
        operation = self.__get_operation(feed.__class__.__name__)
        return self.__store_feed(operation, feed.get())

    def __get_operation(self, feed_class_name):
        return self.operation_map[feed_class_name]

    def __store_feed(self, operation, feed):
        entries = list(feed)
        if not entries:
            return 0
        connection = psycopg2.connect(self.connection_string)
        cursor = connection.cursor()
        try:
            cursor.executemany(operation, entries)
            connection.commit()
        except Exception:
            connection.rollback()
            raise
        finally:
            cursor.close()
            connection.close()
        return len(entries)
