# StockCat

Stock analysis and fundamental data ingestion for the Taipei stock market (TWSE / TPEx).

## Requirements & Setup (Python 3.12+)

```bash
python3 -m venv .venv
source .venv/bin/activate
pip install -e ".[dev]"
```

Optional environment variables:
- `FINMIND_API_TOKEN`: Free registered token from [FinMind](https://finmindtrade.com/) (raises quota from 300 to 600 req/hr).
- `DATABASE_URL`: Database URL used when `--store` is passed.
  - Defaults to **SQLite** (`sqlite:///./stockcat/data/stockcat.db`, zero server setup, tables auto-initialized from `database/sqlite/init.sql`).
  - Optional **PostgreSQL**: install `pip install -e ".[postgres]"` and set `DATABASE_URL="postgresql://stockcat:stockcat@localhost/stockcat"`.

## Modern Live Data CLI (`stockcat sync`)

```bash
# Official TWSE/TPEx ISIN stock symbol list (HTTPS)
stockcat sync --dataset stock_symbol --source isin --common-stocks-only --limit 5

# Historical monthly revenue, financial statements, or dividends via FinMind v4
stockcat sync --dataset operating_revenue --symbol 2330 --start-date 2025-01-01 --json
stockcat sync --dataset balance_sheet --symbol 2330 --start-date 2025-01-01 --limit 5
stockcat sync --dataset income_statement --symbol 2330 --start-date 2025-01-01 --limit 5
stockcat sync --dataset cash_flow --symbol 2330 --start-date 2025-01-01 --limit 5
stockcat sync --dataset dividend_policy --symbol 2330 --start-date 2024-01-01 --json

# Zero-auth latest-period whole-market snapshot via TWSE / TPEx OpenAPI
stockcat sync --dataset operating_revenue --source openapi --market all --limit 5

# Persist into local SQLite (default: ./stockcat/data/stockcat.db)
stockcat sync --dataset operating_revenue --symbol 2330 --start-date 2025-01-01 --store

# Or store into a custom SQLite path
stockcat sync --dataset operating_revenue --symbol 2330 --start-date 2025-01-01 --store --database sqlite:///./my_stocks.db
```

You can also run via `python3 -m stockcat sync ...`.

## Verification & Offline Unit Tests

```bash
# Syntax check (Python 3.12+)
python3 -W error::SyntaxWarning -m compileall -f -q main.py stockcat

# Offline unit tests (common + legacy assemblers + modern providers + SQLite database)
pytest stockcat/tests/unit/common stockcat/tests/unit/assembler stockcat/tests/unit/provider stockcat/tests/unit/database
```
