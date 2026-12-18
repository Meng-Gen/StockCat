#!/usr/bin/env node
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createSqliteStore } from "../src/sqliteStore.js";
import {
  DEFAULT_PYTHON_SQLITE_PATH,
  importFromPythonSqlite,
} from "../src/pythonSqliteImporter.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const pythonDbPath =
  process.argv[2] ||
  process.env.PYTHON_SQLITE_PATH ||
  DEFAULT_PYTHON_SQLITE_PATH;

const webDbPath =
  process.argv[3] ||
  process.env.SQLITE_PATH ||
  path.resolve(__dirname, "..", "data", "stockcat-web.db");

const store = await createSqliteStore(webDbPath);
const summary = await importFromPythonSqlite({
  pythonDbPath,
  stockStore: store,
});

console.log(
  `Imported ${summary.importedCount} stocks ` +
    `(${summary.withDailyPrices} with daily prices, ${summary.withFundamentals} with full financials) ` +
    `from ${summary.pythonDbPath} -> ${webDbPath} ` +
    `(total tracked: ${summary.totalStocks}, ${summary.durationMs}ms)`,
);
