import fs from "node:fs";
import path from "node:path";

/**
 * Local SQLite storage backend for StockCat Web Dashboard.
 * Uses Node.js 22's built-in `node:sqlite` (DatabaseSync) so running locally
 * requires zero native compilation and zero Firebase/GCP credentials.
 */
export async function createSqliteStore(dbPath) {
  const { DatabaseSync } = await import("node:sqlite");
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });

  const db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;

    CREATE TABLE IF NOT EXISTS stocks (
      symbol TEXT PRIMARY KEY,
      data TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS watchlists (
      symbol TEXT PRIMARY KEY,
      data TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS screener_presets (
      id TEXT PRIMARY KEY,
      data TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
  `);

  const selectAllStocks = db.prepare("SELECT data FROM stocks ORDER BY symbol ASC");
  const selectStock = db.prepare("SELECT data FROM stocks WHERE symbol = ?");
  const upsertStockStmt = db.prepare(`
    INSERT INTO stocks (symbol, data, updated_at)
    VALUES (?, ?, ?)
    ON CONFLICT(symbol) DO UPDATE SET
      data = excluded.data,
      updated_at = excluded.updated_at
  `);

  const selectAllWatchlists = db.prepare("SELECT data FROM watchlists ORDER BY symbol ASC");
  const upsertWatchlistStmt = db.prepare(`
    INSERT INTO watchlists (symbol, data, updated_at)
    VALUES (?, ?, ?)
    ON CONFLICT(symbol) DO UPDATE SET
      data = excluded.data,
      updated_at = excluded.updated_at
  `);
  const deleteWatchlistStmt = db.prepare("DELETE FROM watchlists WHERE symbol = ?");

  const selectAllPresets = db.prepare("SELECT data FROM screener_presets ORDER BY updated_at ASC");
  const upsertPresetStmt = db.prepare(`
    INSERT INTO screener_presets (id, data, updated_at)
    VALUES (?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      data = excluded.data,
      updated_at = excluded.updated_at
  `);
  const deletePresetStmt = db.prepare("DELETE FROM screener_presets WHERE id = ?");

  function runInTransaction(fn) {
    db.exec("BEGIN");
    try {
      const result = fn();
      db.exec("COMMIT");
      return result;
    } catch (err) {
      try {
        db.exec("ROLLBACK");
      } catch {
        // Ignore rollback errors
      }
      throw err;
    }
  }

  return {
    dbPath,

    async getAllStocks() {
      return selectAllStocks.all().map((row) => JSON.parse(row.data));
    },

    async getStock(symbol) {
      const row = selectStock.get(symbol);
      return row ? JSON.parse(row.data) : null;
    },

    async setStock(stock) {
      const now = stock.updatedAt || new Date().toISOString();
      upsertStockStmt.run(stock.symbol, JSON.stringify(stock), now);
    },

    async setStocksBatch(stocks) {
      if (!stocks.length) return;
      runInTransaction(() => {
        for (const stock of stocks) {
          const now = stock.updatedAt || new Date().toISOString();
          upsertStockStmt.run(stock.symbol, JSON.stringify(stock), now);
        }
      });
    },

    async mergeStocksBatch(items) {
      if (!items.length) return;
      runInTransaction(() => {
        for (const { symbol, patch } of items) {
          const row = selectStock.get(symbol);
          const existing = row ? JSON.parse(row.data) : { symbol };
          const merged = { ...existing, ...patch, symbol };
          const now = merged.updatedAt || new Date().toISOString();
          upsertStockStmt.run(symbol, JSON.stringify(merged), now);
        }
      });
    },

    getWatchlists() {
      return selectAllWatchlists.all().map((row) => JSON.parse(row.data));
    },

    upsertWatchlist(item) {
      const now = item.updatedAt || new Date().toISOString();
      upsertWatchlistStmt.run(item.symbol, JSON.stringify(item), now);
      return item;
    },

    deleteWatchlist(symbol) {
      deleteWatchlistStmt.run(symbol);
    },

    getPresets() {
      return selectAllPresets.all().map((row) => JSON.parse(row.data));
    },

    upsertPreset(item) {
      const now = item.updatedAt || new Date().toISOString();
      upsertPresetStmt.run(item.id, JSON.stringify(item), now);
      return item;
    },

    deletePreset(id) {
      deletePresetStmt.run(id);
    },
  };
}
