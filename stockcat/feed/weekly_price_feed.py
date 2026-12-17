from stockcat.feed.aries_feed import AriesFeed


class WeeklyPriceFeed(AriesFeed):
    """Feed of weekly OHLCV market price records (one bar per ISO week per stock).

    Each entry dict contains:
        week_date (Monday of ISO week), trade_date (latest trading day in week),
        stock_symbol, open_price, high_price, low_price, close_price,
        volume, turnover, spread
    """
