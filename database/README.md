Database
========

StockCat uses **SQLite** as its default local database (zero server setup, built into Python 3.12's `sqlite3` standard library), while retaining **PostgreSQL** as an optional backend via `DATABASE_URL`.

Backends
--------
* **SQLite (Default):** See [sqlite/README.md](sqlite/README.md) and [sqlite/init.sql](sqlite/init.sql).
  * Default path: `sqlite:///./stockcat/data/stockcat.db` (auto-created and initialized on first run).
  * Override via environment variable:
    ```bash
    export DATABASE_URL="sqlite:///./my_stockcat.db"
    ```
  * In-memory database (useful for tests): `sqlite:///:memory:`
* **PostgreSQL (Optional):** See [postgres/README.md](postgres/README.md) and [postgres/init.sql](postgres/init.sql).
  * Install optional driver: `pip install -e ".[postgres]"`
  * Configure via `DATABASE_URL`:
    ```bash
    export DATABASE_URL="postgresql://stockcat:stockcat@localhost/stockcat"
    ```

Tables (All Backends)
---------------------
1. `stock_symbol` — TWSE / TPEx ticker directory (`release_date`, `stock_symbol`, `stock_name`, `isin_code`, `listing_date`, `market_category`, `industry_category`, `cfi_code`)
2. `operating_revenue` — Monthly operating revenue
3. `balance_sheet` — Quarterly balance sheet line items
4. `income_statement` — Quarterly income statement line items
5. `cash_flow` — Quarterly cash flow line items
6. `dividend_policy` — Cash/stock dividends and payout ratios
7. `capital_increase_history` — Capital increase history (`現金增資`, `盈餘轉增資`, `公積及其他`)
8. `daily_price` — Daily OHLCV market prices (`trade_date`, `stock_symbol`, `open_price`, `high_price`, `low_price`, `close_price`, `volume`, `turnover`, `spread`)
9. `weekly_price` — Weekly ISO-week OHLCV bars (`week_date`, `trade_date`, `stock_symbol`, `open_price`, `high_price`, `low_price`, `close_price`, `volume`, `turnover`, `spread`)
10. `valuation` — Weekly valuation multiples, latest reading per ISO week (`week_date`, `trade_date`, `stock_symbol`, `pe_ratio`, `pb_ratio`, `dividend_yield`)

Management Tools
----------------
* **SQLite:** Built-in `sqlite3` CLI, [DB Browser for SQLite](https://sqlitebrowser.org/), or Datasette
* **PostgreSQL:** `psql` or [pgAdmin](https://www.pgadmin.org/)
