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
- `DATABASE_URL`: Database URL used when persisting or querying data.
  - Defaults to **SQLite** (`sqlite:///./stockcat/data/stockcat.db`, zero server setup, tables auto-initialized from `database/sqlite/init.sql`).
  - Optional **PostgreSQL**: install `pip install -e ".[postgres]"` and set `DATABASE_URL="postgresql://stockcat:stockcat@localhost/stockcat"`.

## Modern Live Data & Analysis CLI

### 1. Single-dataset sync (`stockcat sync`)

```bash
# Official TWSE/TPEx ISIN stock symbol list (HTTPS)
stockcat sync --dataset stock_symbol --source isin --common-stocks-only --store

# Historical or incremental single-symbol fetch via FinMind v4
stockcat sync --dataset operating_revenue --symbol 2330 --start-date 2025-01-01 --store
stockcat sync --dataset weekly_price --symbol 2330 --start-date 2025-01-01 --store   # lightweight weekly OHLCV (or use daily_price)
stockcat sync --dataset valuation --symbol 2330 --start-date 2025-01-01 --store      # weekly P/E, P/B, dividend yield
stockcat sync --dataset operating_revenue --symbol 2330 --incremental --store
stockcat sync --dataset income_statement --symbol 2330 --start-date 2025-01-01 --limit 5
stockcat sync --dataset dividend_policy --symbol 2330 --start-date 2024-01-01 --json

# Zero-auth latest-period whole-market snapshot via TWSE / TPEx OpenAPI
stockcat sync --dataset operating_revenue --source openapi --market all --store
stockcat sync --dataset weekly_price --source openapi --market all --store
stockcat sync --dataset valuation --source openapi --market all --store
```

### 2. Batch & incremental sync (`stockcat sync-batch`)

Supports watchlists (`--watchlist`), DB symbol lists (`--from-db`), automatic incremental `start_date` detection (`--incremental`, enabled by default), and resumable JSON checkpoints (exits with code `2` if paused by an upstream rate limit — re-run to resume):

```bash
# Sync multiple datasets for a watchlist file (newline/comma separated, # comments allowed)
stockcat sync-batch \
  --dataset operating_revenue --dataset income_statement --dataset balance_sheet \
  --dataset cash_flow --dataset dividend_policy --dataset weekly_price --dataset valuation \
  --watchlist watchlist.txt \
  --start-date 2024-01-01

# Sync active common stocks from SQLite stock_symbol table (chunked with --max-symbols)
stockcat sync-batch --dataset operating_revenue --from-db --max-symbols 50 --start-date 2025-01-01

# Gentle background backfill paced for FinMind hourly quotas (~6.5s with FINMIND_API_TOKEN, ~12.5s without)
stockcat sync-batch --dataset all --from-db --start-date 2025-01-01 --delay 6.5 --rate-limit-wait 3600
```

### 3. Fundamental & valuation report / screening (`stockcat report` / `stockcat screen`)

```bash
# Print fundamental & valuation summary (price, P/E, P/B, yield, 52w range, revenue, margins, ROE, FCF, dividends)
stockcat report --symbol 2330
stockcat report --symbol 2330 --json

# Screen and rank stored stocks by fundamentals and valuation multiples
stockcat screen \
  --max-pe 18 --max-pb 3 --min-dividend-yield 3.5 \
  --min-revenue-yoy 10 --min-roe 15 --max-debt-ratio 60 --positive-fcf \
  --sort-by dividend_yield_pct --limit 20
```

You can also run any command via `python3 -m stockcat ...` or `python3 main.py ...`.

## Web Dashboard & Deployment

StockCat includes a responsive web dashboard in [`web/`](web/) (`web/server.js` + `web/public/`) featuring a Taiwan stock screener, weekly price & valuation charts, personal watchlists/presets, and live TWSE/TPEx/FinMind sync:

```bash
cd web
npm install
npm run build
npm start   # http://localhost:8080
```

See [docs/DEPLOY.md](docs/DEPLOY.md) for step-by-step instructions to deploy to **Google Cloud Run (free Starter Tier)**, map a free `.cloud.run` custom URL, or stop/delete the service.

### Managing Allowed Google Accounts (Cloud Run)

On Cloud Run with Firestore, setting `AUTH_ALLOWED_EMAIL` enables the app-level Firebase Auth Google Sign-In gate (automatically skipped on `localhost`). No code change, rebuild, or commit is needed — pass a comma-separated list of verified Google emails using `gcloud`'s `^:^` custom delimiter so commas stay inside the value:

```bash
gcloud run services update stockcat-web \
  --project="<PROJECT_ID>" \
  --region="<REGION>" \
  --update-env-vars="^:^AUTH_ALLOWED_EMAIL=<OWNER_EMAIL>,<SECOND_EMAIL>"
```

Check the current allowlist:

```bash
gcloud run services describe stockcat-web \
  --project="<PROJECT_ID>" \
  --region="<REGION>" \
  --format="value(spec.template.spec.containers[0].env)"
```

To remove an account, re-run `gcloud run services update` without that email. Removing all emails disables the sign-in gate. Each allowed user shares market/stock data while keeping private watchlists and screener presets.

## Verification & Offline Unit Tests

```bash
# Syntax check (Python 3.12+)
python3 -W error::SyntaxWarning -m compileall -f -q main.py stockcat

# All offline unit tests (configured via pyproject.toml testpaths)
pytest
```
