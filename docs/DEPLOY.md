# Deploying the StockCat Web Dashboard

StockCat's responsive web dashboard lives in the [`web/`](../web) subdirectory (`web/server.js` + `web/public/`) for screening TWSE/TPEx stocks, inspecting weekly price & valuation charts, managing personal watchlists/notes, and triggering live TWSE/TPEx/FinMind syncs.

---

## 1. Google Cloud Starter Tier (Free, Billing-Free Live URL)

Google Cloud Starter Tier runs with **no billing account attached**, so it cannot charge you — if a free-tier quota is ever reached, requests stop instead of billing.

### Prerequisites
- `gcloud` CLI (v595+) signed into your personal Google Account
- Node.js 22+ (or Bun for faster local installs)

### Build & Deploy to Cloud Run
Run all web commands from the `web/` directory:

```bash
cd web

# 0. On a fresh clone, copy firebase-applet-config.example.json -> firebase-applet-config.json
#    and fill in your Firebase Web App SDK config + Firestore database ID (stockcat-db).

# 1. Install dependencies and build the browser bundle
npm install
npm run build

# 2. Deploy Firestore security rules (once, or whenever web/firestore.rules changes)
gcloud alpha firebase security-rules release "cloud.firestore/stockcat-db" \
  --source=firestore.rules \
  --project="$(gcloud config get project --quiet)" \
  --quiet

# 3. Deploy to Cloud Run directly from web/ (no Dockerfile needed)
CLOUDSDK_CORE_INTERACTIVE_UX_STYLE=OFF gcloud alpha run deploy stockcat-web \
  --project="$(gcloud config get project --quiet)" \
  --source . --no-build --base-image=nodejs22 --run-upload \
  --region=us-east1 --allow-unauthenticated \
  --max=1 --no-cpu-boost \
  --labels=managed-by=antigravity --quiet
```

### Optional: Map a Free `.cloud.run` Custom URL
```bash
gcloud alpha run domain-mappings create \
  --service=stockcat-web \
  --domain=<your-subdomain>.cloud.run \
  --project="$(gcloud config get project --quiet)" \
  --region=us-east1 --quiet
```
> Allow ~8–10 seconds for DNS/TLS propagation, and authorize the custom domain in Firebase Auth (`gcloud alpha firebase auth providers enable ... --redirect-uris=...`).

### Stop / Delete the Cloud Run Service
If you ever want to take the service offline completely:
```bash
gcloud run services delete stockcat-web \
  --project="$(gcloud config get project --quiet)" \
  --region=us-east1 --quiet
```
If you mapped a `.cloud.run` domain, delete the mapping too:
```bash
gcloud alpha run domain-mappings delete \
  --domain=<your-subdomain>.cloud.run \
  --project="$(gcloud config get project --quiet)" \
  --region=us-east1 --quiet
```

---

## 2. Running Locally with SQLite (Zero Firebase / GCP Setup)

On a fresh clone (without `web/firebase-applet-config.json`), `web/server.js` automatically uses **local SQLite** (`web/data/stockcat-web.db`) via Node.js 22's built-in `node:sqlite` — no Firebase project, `gcloud` login, or Google Sign-In required:

```bash
cd web
npm install
npm run build
npm run start:local   # or: PORT=8080 STORAGE=sqlite npm start
```

Open **`http://localhost:8080`** in your browser.
- Synced stocks (daily prices, DuPont, Capital Structure, Evaluation Index, Expected Price), watchlists, thesis notes, and saved presets are all persisted in `web/data/stockcat-web.db` (override path with `SQLITE_PATH=/path/to/my.db`).
- To test against **Firestore + Google Sign-In** locally instead, create `web/firebase-applet-config.json` from `web/firebase-applet-config.example.json`, run `gcloud auth application-default login`, and start with `PORT=8080 npm start` (always open `http://localhost:8080`, not `127.0.0.1`).

---

## 3. Syncing Directly from Python SQLite (`stockcat/data/stockcat.db`)

For bulk-populating **all Taiwan stocks** locally on your MacBook:

1. Sync Taiwan stocks into `stockcat/data/stockcat.db` from the repository root:
```bash
pip install -e ".[dev]"
stockcat sync --dataset stock_symbol --source isin --market all --store
stockcat sync --dataset daily_price --source openapi --market all --store
stockcat sync --dataset valuation --source openapi --market all --store
# Optional: sync full financial statements for specific symbols
stockcat sync --dataset income_statement --source finmind --symbol 2330 --store
stockcat sync --dataset balance_sheet --source finmind --symbol 2330 --store
stockcat sync --dataset cash_flow --source finmind --symbol 2330 --store
stockcat sync --dataset operating_revenue --source finmind --symbol 2330 --store
```

2. Import `stockcat/data/stockcat.db` into the web dashboard's local SQLite (`web/data/stockcat-web.db`) using **any** of these three methods:
   - **CLI command:** `cd web && npm run import:python` (or `node scripts/import-python-sqlite.js /custom/path/stockcat.db`)
   - **One-click UI button:** Start `npm run start:local`, open `http://localhost:8080`, and click **`Import Python DB`** in the topbar.
   - **Auto-import on startup:** `AUTO_IMPORT_PYTHON_DB=1 npm run start:local`

> `stockcat/data/stockcat.db` is opened **read-only**, so importing never locks or modifies your Python database, and custom watchlists/notes/presets in `web/data/stockcat-web.db` are preserved.
