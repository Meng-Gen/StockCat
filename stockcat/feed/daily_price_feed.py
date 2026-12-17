from stockcat.feed.aries_feed import AriesFeed


class DailyPriceFeed(AriesFeed):
    """Feed of daily OHLCV market price records.

    Each entry dict contains:
        trade_date, stock_symbol, open_price, high_price, low_price,
        close_price, volume, turnover, spread
    """
