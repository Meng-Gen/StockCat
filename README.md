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
- `DATABASE_URL`: Database URL used when persisting data.
  - Defaults to **SQLite** (`sqlite:///./stockcat/data/stockcat.db`, zero server setup, tables auto-initialized from `database/sqlite/init.sql`).
  - Optional **PostgreSQL**: install `pip install -e ".[postgres]"` and set `DATABASE_URL="postgresql://stockcat:stockcat@localhost/stockcat"`.

## Modern Live Data CLI

### Single-dataset sync (`stockcat sync`)

```bash
# Official TWSE/TPEx ISIN stock symbol list (HTTPS)
stockcat sync --dataset stock_symbol --source isin --common-stocks-only --store

# Historical or incremental single-symbol fetch via FinMind v4
stockcat sync --dataset operating_revenue --symbol 2330 --start-date 2025-01-01 --store
stockcat sync --dataset operating_revenue --symbol 2330 --incremental --store
stockcat sync --dataset income_statement --symbol 2330 --start-date 2025-01-01 --limit 5
stockcat sync --dataset dividend_policy --symbol 2330 --start-date 2024-01-01 --json

# Zero-auth latest-period whole-market snapshot via TWSE / TPEx OpenAPI
stockcat sync --dataset operating_revenue --source openapi --market all --store
```

### Batch & incremental sync (`stockcat sync-batch`)

Supports watchlists (`--watchlist`), DB symbol lists (`--from-db`), automatic incremental `start_date` detection (`--incremental`, enabled by default), and resumable JSON checkpoints (exits with code `2` if paused by an upstream rate limit — re-run to resume):

```bash
# Sync multiple datasets for a watchlist file (newline/comma separated, # comments allowed)
stockcat sync-batch \
  --dataset operating_revenue --dataset income_statement --dataset dividend_policy \
  --watchlist watchlist.txt \
  --start-date 2024-01-01

# Sync active common stocks from SQLite stock_symbol table (chunked with --max-symbols)
stockcat sync-batch \
  --dataset operating_revenue --dataset balance_sheet \
  --from-db --max-symbols 50 \
  --start-date 2025-01-01

# Start a fresh run ignoring previous checkpoint, with 90-day lookback for restatements
stockcat sync-batch --dataset all --symbol 2330 --lookback-days 90 --reset-checkpoint
```

You can also run via `python3 -m stockcat ...`.

## Verification & Offline Unit Tests

```bash
# Syntax check (Python 3.12+)
python3 -W error::SyntaxWarning -m compileall -f -q main.py stockcat

# All offline unit tests (common + assemblers + providers + SQLite database + batch pipeline)
pytest stockcat/tests/unit/common stockcat/tests/unit/assembler stockcat/tests/unit/provider stockcat/tests/unit/database stockcat/tests/unit/pipeline
```
