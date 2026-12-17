from stockcat.feed.aries_feed import AriesFeed


class ValuationFeed(AriesFeed):
    """Feed of weekly valuation metrics (P/E, P/B, Dividend Yield).

    Each entry dict contains:
        week_date (Monday of ISO week), trade_date (latest trading day in week),
        stock_symbol, pe_ratio, pb_ratio, dividend_yield
    """
