import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";
import express from "express";
import { initializeApp as initializeAdminApp, getApps as getAdminApps } from "firebase-admin/app";
import { getAuth as getAdminAuth } from "firebase-admin/auth";
import { getFirestore as getAdminFirestore } from "firebase-admin/firestore";
import {
  buildDailySeries,
  buildDupontFromMetrics,
  buildExtendedAnalyticsFromMetrics,
  enrichMonthlyRevenue,
  getSeedStocks,
} from "./src/seedData.js";
import { createSqliteStore } from "./src/sqliteStore.js";
import {
  DEFAULT_PYTHON_SQLITE_PATH,
  importFromPythonSqlite,
} from "./src/pythonSqliteImporter.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PYTHON_SQLITE_PATH = process.env.PYTHON_SQLITE_PATH
  ? path.resolve(process.env.PYTHON_SQLITE_PATH)
  : DEFAULT_PYTHON_SQLITE_PATH;

const firebaseConfigPath = path.join(__dirname, "firebase-applet-config.json");
const hasFirebaseConfig = fs.existsSync(firebaseConfigPath);
const requestedStorage = String(process.env.STORAGE || "").trim().toLowerCase();
const IS_CLOUD_RUN = Boolean(process.env.K_SERVICE);
const USE_SQLITE =
  !IS_CLOUD_RUN &&
  (requestedStorage === "sqlite" || (requestedStorage !== "firestore" && !hasFirebaseConfig));

let firebaseConfig = null;
let adminAuth = null;
let sqliteStore = null;
let stockStore = null;

if (USE_SQLITE) {
  const dbPath = process.env.SQLITE_PATH
    ? path.resolve(process.env.SQLITE_PATH)
    : path.join(__dirname, "data", "stockcat-web.db");
  sqliteStore = await createSqliteStore(dbPath);
  stockStore = sqliteStore;
} else {
  if (!hasFirebaseConfig) {
    throw new Error(
      `Missing ${firebaseConfigPath}. Copy firebase-applet-config.example.json or run with STORAGE=sqlite for local SQLite mode.`,
    );
  }
  firebaseConfig = JSON.parse(fs.readFileSync(firebaseConfigPath, "utf8"));
  const adminApp = getAdminApps().length
    ? getAdminApps()[0]
    : initializeAdminApp({ projectId: firebaseConfig.projectId });
  adminAuth = getAdminAuth(adminApp);
  const db = getAdminFirestore(adminApp, firebaseConfig.firestoreDatabaseId);

  let firestoreCache = null;

  stockStore = {
    async getAllStocks() {
      if (firestoreCache) {
        return [...firestoreCache.values()].sort((a, b) =>
          String(a.symbol).localeCompare(String(b.symbol)),
        );
      }
      const snap = await db.collection("stocks").get();
      const map = new Map();
      for (const d of snap.docs) {
        const data = d.data();
        if (data?.symbol) map.set(data.symbol, data);
      }
      firestoreCache = map;
      return [...map.values()].sort((a, b) =>
        String(a.symbol).localeCompare(String(b.symbol)),
      );
    },
    async getStock(symbol) {
      if (firestoreCache && firestoreCache.has(symbol)) {
        return firestoreCache.get(symbol);
      }
      const snap = await db.collection("stocks").doc(symbol).get();
      if (!snap.exists) return null;
      const data = snap.data();
      if (firestoreCache && data?.symbol) {
        firestoreCache.set(data.symbol, data);
      }
      return data;
    },
    async setStock(stock) {
      await db.collection("stocks").doc(stock.symbol).set(stock);
      if (firestoreCache && stock?.symbol) {
        firestoreCache.set(stock.symbol, stock);
      }
    },
    async setStocksBatch(stocks) {
      if (!stocks.length) return;
      for (let i = 0; i < stocks.length; i += 400) {
        const batch = db.batch();
        for (const stock of stocks.slice(i, i + 400)) {
          batch.set(db.collection("stocks").doc(stock.symbol), stock);
        }
        await batch.commit();
      }
      if (firestoreCache) {
        for (const stock of stocks) {
          if (stock?.symbol) firestoreCache.set(stock.symbol, stock);
        }
      }
    },
    async mergeStocksBatch(items) {
      if (!items.length) return;
      for (let i = 0; i < items.length; i += 400) {
        const batch = db.batch();
        for (const { symbol, patch } of items.slice(i, i + 400)) {
          batch.set(db.collection("stocks").doc(symbol), patch, { merge: true });
        }
        await batch.commit();
      }
      if (firestoreCache) {
        for (const { symbol, patch } of items) {
          const prev = firestoreCache.get(symbol) || { symbol };
          firestoreCache.set(symbol, { ...prev, ...patch });
        }
      }
    },
  };
}

const app = express();
app.use(express.json({ limit: "256kb" }));

// Pre-serialized + gzipped /api/stocks payload cache
let stocksPayloadCache = { raw: null, gz: null, version: 0 };
let stocksCacheVersion = 1;
function invalidateStocksPayloadCache() {
  stocksCacheVersion += 1;
  stocksPayloadCache.raw = null;
  stocksPayloadCache.gz = null;
}

for (const method of ["setStock", "setStocksBatch", "mergeStocksBatch"]) {
  if (typeof stockStore[method] === "function") {
    const orig = stockStore[method].bind(stockStore);
    stockStore[method] = async (...args) => {
      const result = await orig(...args);
      invalidateStocksPayloadCache();
      return result;
    };
  }
}

// Pre-compressed static asset cache (zero external dependencies)
const publicDir = path.join(__dirname, "public");
const staticGzipCache = new Map();
const GZIP_EXTS = new Set([".html", ".css", ".js", ".json", ".svg", ".webmanifest"]);

app.use((req, res, next) => {
  if (req.method !== "GET" && req.method !== "HEAD") return next();
  const acceptGzip = /\bgzip\b/i.test(String(req.headers["accept-encoding"] || ""));
  if (!acceptGzip) return next();

  const relPath = req.path === "/" ? "/index.html" : req.path;
  const ext = path.extname(relPath).toLowerCase();
  if (!GZIP_EXTS.has(ext)) return next();

  const absPath = path.resolve(publicDir, "." + relPath);
  if (!absPath.startsWith(publicDir + path.sep)) return next();

  let stat;
  try {
    stat = fs.statSync(absPath);
    if (!stat.isFile()) return next();
  } catch {
    return next();
  }

  let entry = staticGzipCache.get(absPath);
  if (!entry || entry.mtimeMs !== stat.mtimeMs) {
    const raw = fs.readFileSync(absPath);
    entry = { mtimeMs: stat.mtimeMs, gz: zlib.gzipSync(raw, { level: 6 }) };
    staticGzipCache.set(absPath, entry);
  }

  const maxAge = ext === ".html" ? 0 : 300;
  res.setHeader("Content-Encoding", "gzip");
  res.setHeader("Vary", "Accept-Encoding");
  res.setHeader("Cache-Control", `public, max-age=${maxAge}`);
  res.type(ext);
  res.setHeader("Content-Length", String(entry.gz.length));
  if (req.method === "HEAD") return res.end();
  return res.end(entry.gz);
});

app.use(express.static(publicDir, {
  setHeaders(res, filePath) {
    const ext = path.extname(filePath).toLowerCase();
    res.setHeader("Cache-Control", ext === ".html" ? "public, max-age=0" : "public, max-age=300");
  },
}));

// ── Numeric / Date / Weekly Aggregation Helpers (mirrors StockCat Phase 7) ──

function parseNum(val) {
  if (val === null || val === undefined || typeof val === "boolean") return null;
  if (typeof val === "number") return Number.isFinite(val) ? val : null;
  const text = String(val).trim().replace(/\u3000/g, "");
  if (!text || /^[-－—]+$/.test(text) || ["N/A", "NA", "null", "None", "不適用"].includes(text)) {
    return null;
  }
  const n = Number(text.replace(/,/g, ""));
  return Number.isFinite(n) ? n : null;
}

function parseRocDate(val) {
  if (!val) return null;
  const text = String(val).trim();
  if (/^\d{4}-\d{2}-\d{2}/.test(text)) return text.slice(0, 10);
  const compact = text.match(/^(\d{2,3})(\d{2})(\d{2})$/);
  if (compact) {
    const y = Number(compact[1]) + 1911;
    return `${y}-${compact[2]}-${compact[3]}`;
  }
  return null;
}

function weekStartIso(isoDate) {
  const d = new Date(`${isoDate}T00:00:00Z`);
  const day = d.getUTCDay(); // 0=Sun..6=Sat
  const diff = day === 0 ? -6 : 1 - day;
  d.setUTCDate(d.getUTCDate() + diff);
  return d.toISOString().slice(0, 10);
}

function aggregateDailyToWeeklyPrices(dailyRows) {
  const grouped = new Map();
  for (const r of dailyRows) {
    if (!r.date || !r.close || r.close <= 0) continue;
    const wk = weekStartIso(r.date);
    if (!grouped.has(wk)) grouped.set(wk, []);
    grouped.get(wk).push(r);
  }
  const weekly = [];
  for (const [weekDate, days] of [...grouped.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    days.sort((a, b) => a.date.localeCompare(b.date));
    const first = days[0];
    const last = days[days.length - 1];
    weekly.push({
      weekDate,
      tradeDate: last.date,
      open: first.open > 0 ? first.open : first.close,
      high: Math.max(...days.map((d) => (d.high > 0 ? d.high : d.close))),
      low: Math.min(...days.map((d) => (d.low > 0 ? d.low : d.close))),
      close: last.close,
      volume: days.reduce((acc, d) => acc + (d.volume || 0), 0),
      spread: Number(days.reduce((acc, d) => acc + (d.spread || 0), 0).toFixed(2)),
    });
  }
  return weekly;
}

function pctChange(curr, prev) {
  if (curr === null || prev === null || prev === 0) return null;
  return Number((((curr - prev) / Math.abs(prev)) * 100).toFixed(2));
}

async function fetchJsonWithTimeout(url, timeoutMs = 10000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const resp = await fetch(url, {
      signal: controller.signal,
      headers: { "User-Agent": "StockCat-Web/1.0", Accept: "application/json" },
    });
    if (!resp.ok) throw new Error(`HTTP ${resp.status} for ${url}`);
    return await resp.json();
  } finally {
    clearTimeout(timer);
  }
}

async function fetchFinMindDataset(dataset, symbol, startDate) {
  const params = new URLSearchParams({ dataset, data_id: symbol, start_date: startDate });
  const url = `https://api.finmindtrade.com/api/v4/data?${params.toString()}`;
  const json = await fetchJsonWithTimeout(url, 12000);
  if (json.status !== 200 || !Array.isArray(json.data)) {
    throw new Error(json.msg || `FinMind returned status ${json.status}`);
  }
  return json.data;
}

async function fetchCapitalStructure(symbol) {
  const clean = String(symbol || "").trim().toUpperCase();
  const urls = [
    `https://www.moneydj.com/z/zc/zcb/zcb_${clean}.djhtm`,
    `https://djinfo.cathaysec.com.tw/z/zc/zcb/zcb_${clean}.djhtm`,
  ];
  for (const url of urls) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    try {
      const resp = await fetch(url, {
        signal: controller.signal,
        headers: { "User-Agent": "Mozilla/5.0 (compatible; StockCat/1.0)" },
      });
      if (!resp.ok) continue;
      const html = new TextDecoder("big5").decode(await resp.arrayBuffer());
      const rows = [];
      for (const tr of html.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/gi)) {
        const cells = [...tr[1].matchAll(/<t[dh][^>]*>([\s\S]*?)<\/t[dh]>/gi)].map((m) =>
          m[1].replace(/<[^>]+>/g, "").replace(/&nbsp;/g, " ").trim(),
        );
        if (cells.length === 7 && /^\d{2,4}$/.test(cells[0])) {
          const rawYr = Number(cells[0]);
          const year = rawYr < 1900 ? rawYr + 1911 : rawYr;
          const spoBn = Math.max(0, Number((parseNum(cells[1]) ?? 0).toFixed(2)));
          const spoPct = Math.max(0, Number((parseNum(cells[2].replace("%", "")) ?? 0).toFixed(2)));
          const earningsBn = Math.max(0, Number((parseNum(cells[3]) ?? 0).toFixed(2)));
          const earningsPct = Math.max(0, Number((parseNum(cells[4].replace("%", "")) ?? 0).toFixed(2)));
          const reserveBn = Math.max(0, Number((parseNum(cells[5]) ?? 0).toFixed(2)));
          const reservePct = Math.max(0, Number((parseNum(cells[6].replace("%", "")) ?? 0).toFixed(2)));
          rows.push({ year, spoBn, spoPct, earningsBn, earningsPct, reserveBn, reservePct });
        }
      }
      if (rows.length) {
        rows.sort((a, b) => a.year - b.year);
        return rows.slice(-35);
      }
    } catch (_err) {
      // Fall back to secondary mirror
    } finally {
      clearTimeout(timer);
    }
  }
  return [];
}

async function syncSingleSymbolFromLive(symbol, existingDoc = null) {
  const cleanSymbol = String(symbol || "").trim().toUpperCase();
  if (!/^[A-Za-z0-9]{4,10}$/.test(cleanSymbol)) {
    throw new Error("Invalid Taiwan stock symbol format (expected 4-10 alphanumeric characters).");
  }

  const now = new Date();
  const startPriceDate = new Date(now.getTime() - 400 * 86400000).toISOString().slice(0, 10);
  const startRevDate = new Date(now.getTime() - 1150 * 86400000).toISOString().slice(0, 10);
  const startFundDate = `${now.getUTCFullYear() - 5}-01-01`;

  const [priceRes, perRes, revRes, incRes, bsRes, cfRes, divRes, infoRes, capRes] = await Promise.allSettled([
    fetchFinMindDataset("TaiwanStockPrice", cleanSymbol, startFundDate),
    fetchFinMindDataset("TaiwanStockPER", cleanSymbol, startPriceDate),
    fetchFinMindDataset("TaiwanStockMonthRevenue", cleanSymbol, startRevDate),
    fetchFinMindDataset("TaiwanStockFinancialStatements", cleanSymbol, startFundDate),
    fetchFinMindDataset("TaiwanStockBalanceSheet", cleanSymbol, startFundDate),
    fetchFinMindDataset("TaiwanStockCashFlowsStatement", cleanSymbol, startFundDate),
    fetchFinMindDataset("TaiwanStockDividend", cleanSymbol, startFundDate),
    fetchFinMindDataset("TaiwanStockInfo", cleanSymbol, "2020-01-01"),
    fetchCapitalStructure(cleanSymbol),
  ]);

  const rawPrices = priceRes.status === "fulfilled" ? priceRes.value : [];
  const rawPer = perRes.status === "fulfilled" ? perRes.value : [];
  const rawRev = revRes.status === "fulfilled" ? revRes.value : [];
  const rawInc = incRes.status === "fulfilled" ? incRes.value : [];
  const rawBs = bsRes.status === "fulfilled" ? bsRes.value : [];
  const rawCf = cfRes.status === "fulfilled" ? cfRes.value : [];
  const rawDiv = divRes.status === "fulfilled" ? divRes.value : [];
  const rawInfo = infoRes.status === "fulfilled" ? infoRes.value : [];
  const liveCapitalStructure = capRes.status === "fulfilled" ? capRes.value : [];

  if (!rawPrices.length && !rawPer.length && !rawRev.length) {
    throw new Error(`No live market data found for symbol ${cleanSymbol}.`);
  }

  // Company profile
  const latestInfo = rawInfo.length
    ? [...rawInfo].sort((a, b) => String(a.date || "").localeCompare(String(b.date || ""))).pop()
    : null;
  const marketMap = { twse: "上市", tpex: "上櫃", emerging: "興櫃" };
  const name = latestInfo?.stock_name || existingDoc?.name || cleanSymbol;
  const market = marketMap[latestInfo?.type] || existingDoc?.market || "上市";
  const industry = latestInfo?.industry_category || existingDoc?.industry || "其他";

  // Daily OHLCV series (last ~250 trading days ≈ 1 year)
  const dailyNorm = rawPrices
    .map((r) => ({
      date: String(r.date || "").slice(0, 10),
      open: parseNum(r.open) ?? 0,
      high: parseNum(r.max) ?? 0,
      low: parseNum(r.min) ?? 0,
      close: parseNum(r.close) ?? 0,
      volume: parseNum(r.Trading_Volume) ?? 0,
      spread: parseNum(r.spread) ?? 0,
    }))
    .filter((d) => d.date && d.close > 0)
    .sort((a, b) => a.date.localeCompare(b.date));

  const dailyPrices = dailyNorm.slice(-250).map((d) => ({
    tradeDate: d.date,
    open: d.open > 0 ? d.open : d.close,
    high: d.high > 0 ? d.high : d.close,
    low: d.low > 0 ? d.low : d.close,
    close: d.close,
    volume: d.volume,
    spread: Number((d.spread ?? 0).toFixed(2)),
  }));
  const latestBar = dailyPrices[dailyPrices.length - 1] || null;
  const latestTradeDate = latestBar?.tradeDate || existingDoc?.latestTradeDate || now.toISOString().slice(0, 10);
  const closePrice = latestBar?.close ?? existingDoc?.closePrice ?? null;
  const spread = latestBar?.spread ?? existingDoc?.spread ?? null;
  const high52w = dailyPrices.length ? Math.max(...dailyPrices.map((d) => d.high)) : (existingDoc?.high52w ?? null);
  const low52w = dailyPrices.length ? Math.min(...dailyPrices.map((d) => d.low)) : (existingDoc?.low52w ?? null);

  let return1mPct = existingDoc?.return1mPct ?? null;
  let return3mPct = existingDoc?.return3mPct ?? null;
  if (latestBar && dailyPrices.length >= 2) {
    const latestMs = new Date(`${latestBar.tradeDate}T00:00:00Z`).getTime();
    const prior1m = [...dailyPrices].reverse().find((d) => new Date(`${d.tradeDate}T00:00:00Z`).getTime() <= latestMs - 28 * 86400000);
    const prior3m = [...dailyPrices].reverse().find((d) => new Date(`${d.tradeDate}T00:00:00Z`).getTime() <= latestMs - 84 * 86400000);
    if (prior1m) return1mPct = pctChange(closePrice, prior1m.close);
    if (prior3m) return3mPct = pctChange(closePrice, prior3m.close);
  }

  // Latest daily valuation
  const sortedPer = [...rawPer].filter((r) => r.date).sort((a, b) => String(a.date).localeCompare(String(b.date)));
  const latestPer = sortedPer[sortedPer.length - 1] || null;
  const peRatio = parseNum(latestPer?.PER) ?? existingDoc?.peRatio ?? null;
  const pbRatio = parseNum(latestPer?.PBR) ?? existingDoc?.pbRatio ?? null;
  const dividendYieldPct = parseNum(latestPer?.dividend_yield) ?? existingDoc?.dividendYieldPct ?? null;

  // Monthly revenue (with MA3, MA12, and Accumulated YoY %)
  const revByYm = new Map();
  for (const r of rawRev) {
    const y = Number(r.revenue_year);
    const m = Number(r.revenue_month);
    const val = parseNum(r.revenue);
    if (y && m && val !== null) {
      revByYm.set(`${y}-${String(m).padStart(2, "0")}`, val);
    }
  }
  const sortedYms = [...revByYm.keys()].sort();
  const monthlyRevenueAll = sortedYms.map((ym) => {
    const [yStr, mStr] = ym.split("-");
    const y = Number(yStr);
    const m = Number(mStr);
    const curr = revByYm.get(ym);
    const prevM = m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, "0")}`;
    const prevY = `${y - 1}-${mStr}`;
    return {
      month: ym,
      revenueBn: Number((curr / 1e8).toFixed(2)),
      momPct: pctChange(curr, revByYm.get(prevM) ?? null),
      yoyPct: pctChange(curr, revByYm.get(prevY) ?? null),
    };
  });
  const monthlyRevenue = enrichMonthlyRevenue(monthlyRevenueAll).slice(-24);
  const latestRevEntry = monthlyRevenue[monthlyRevenue.length - 1] || null;

  // Quarterly financials
  const incByDate = new Map();
  for (const r of rawInc) {
    const dt = String(r.date || "").slice(0, 10);
    if (!dt) continue;
    if (!incByDate.has(dt)) incByDate.set(dt, {});
    const val = parseNum(r.value);
    if (val !== null) {
      incByDate.get(dt)[r.type] = val;
      if (r.origin_name) incByDate.get(dt)[r.origin_name] = val;
    }
  }
  const sortedIncDates = [...incByDate.keys()].sort();
  const quarterlyFinancials = sortedIncDates.slice(-8).map((dt) => {
    const a = incByDate.get(dt);
    const rev = a.Revenue ?? a["營業收入合計"] ?? a["營業收入"] ?? null;
    const gp = a.GrossProfit ?? a["營業毛利（毛損）淨額"] ?? a["營業毛利（毛損）"] ?? null;
    const op = a.OperatingIncome ?? a["營業利益（損失）"] ?? null;
    const ni = a.IncomeAfterTaxes ?? a["本期淨利（淨損）"] ?? null;
    const eps = a.EPS ?? a["基本每股盈餘（元）"] ?? a["基本每股盈餘"] ?? null;
    const m = Number(dt.slice(5, 7));
    const q = Math.ceil(m / 3);
    return {
      quarter: `${dt.slice(0, 4)}Q${q}`,
      grossMarginPct: rev ? Number(((gp / rev) * 100).toFixed(2)) : null,
      operatingMarginPct: rev ? Number(((op / rev) * 100).toFixed(2)) : null,
      netMarginPct: rev ? Number(((ni / rev) * 100).toFixed(2)) : null,
      eps: eps !== null ? Number(eps.toFixed(2)) : null,
      _netIncome: ni,
    };
  });

  const latestQ = quarterlyFinancials[quarterlyFinancials.length - 1] || null;
  const recent4 = quarterlyFinancials.slice(-4);
  const ttmEps = recent4.length === 4 && recent4.every((q) => q.eps !== null)
    ? Number(recent4.reduce((s, q) => s + q.eps, 0).toFixed(2))
    : (existingDoc?.ttmEps ?? null);
  const ttmNi = recent4.length === 4 && recent4.every((q) => q._netIncome !== null)
    ? recent4.reduce((s, q) => s + q._netIncome, 0)
    : null;

  // Balance Sheet (for ROE, Debt Ratio, Financial Structure, Liquidity, LT Inv, CCC)
  const bsByDate = new Map();
  for (const r of rawBs) {
    if (String(r.type || "").endsWith("_per")) continue;
    const dt = String(r.date || "").slice(0, 10);
    if (!dt) continue;
    if (!bsByDate.has(dt)) bsByDate.set(dt, {});
    const val = parseNum(r.value);
    if (val !== null) {
      bsByDate.get(dt)[r.type] = val;
      if (r.origin_name) bsByDate.get(dt)[r.origin_name] = val;
    }
  }
  const sortedBsDates = [...bsByDate.keys()].sort();
  const latestBsDate = sortedBsDates[sortedBsDates.length - 1];
  const latestBs = latestBsDate ? bsByDate.get(latestBsDate) : {};
  const getAssets = (bs) => bs.TotalAssets ?? bs["資產總額"] ?? bs["資產總計"] ?? null;
  const getLiab = (bs) => bs.TotalLiabilities ?? bs.Liabilities ?? bs["負債總額"] ?? bs["負債總計"] ?? null;
  const getEquity = (bs) => bs.Equity ?? bs["權益總額"] ?? bs["權益總計"] ?? null;

  const totalAssets = getAssets(latestBs);
  const totalLiab = getLiab(latestBs);
  const totalEquity = getEquity(latestBs);
  const debtRatioPct = totalAssets && totalLiab !== null
    ? Number(((totalLiab / totalAssets) * 100).toFixed(2))
    : (existingDoc?.debtRatioPct ?? null);
  const roePct = ttmNi !== null && totalEquity
    ? Number(((ttmNi / totalEquity) * 100).toFixed(2))
    : (existingDoc?.roePct ?? null);

  // DuPont Analysis (Quarterly & Yearly): ROE = ROS * (ATO / 100) * Equity Multiplier
  const makeDupontPoint = (dt, rev, ni, assets, equity) => {
    if (!rev || ni === null || ni === undefined || !assets || !equity) return null;
    return {
      date: dt,
      roe: Number(((ni / equity) * 100).toFixed(2)),
      roa: Number(((ni / assets) * 100).toFixed(2)),
      ros: Number(((ni / rev) * 100).toFixed(2)),
      ato: Number(((rev / assets) * 100).toFixed(2)),
      equity_multiplier: Number((assets / equity).toFixed(2)),
    };
  };

  const dupontQuarterly = [];
  const incByYear = new Map();
  for (const dt of sortedIncDates) {
    const a = incByDate.get(dt);
    const rev = a.Revenue ?? a["營業收入合計"] ?? a["營業收入"] ?? null;
    const ni = a.IncomeAfterTaxes ?? a["本期淨利（淨損）"] ?? null;
    const yr = dt.slice(0, 4);
    if (rev !== null && ni !== null) {
      if (!incByYear.has(yr)) incByYear.set(yr, []);
      incByYear.get(yr).push({ dt, rev, ni });
    }
    const bs = bsByDate.get(dt);
    if (!bs) continue;
    const assets = getAssets(bs);
    const equity = getEquity(bs);
    const pt = makeDupontPoint(dt, rev, ni, assets, equity);
    if (pt) dupontQuarterly.push(pt);
  }

  const bsByYear = new Map();
  for (const dt of sortedBsDates) {
    bsByYear.set(dt.slice(0, 4), { dt, bs: bsByDate.get(dt) });
  }
  const dupontYearly = [];
  for (const yr of [...incByYear.keys()].sort()) {
    const qs = incByYear.get(yr);
    const bsEntry = bsByYear.get(yr);
    if (!qs || qs.length < 4 || !bsEntry) continue;
    const yrRev = qs.reduce((s, q) => s + q.rev, 0);
    const yrNi = qs.reduce((s, q) => s + q.ni, 0);
    const assets = getAssets(bsEntry.bs);
    const equity = getEquity(bsEntry.bs);
    const pt = makeDupontPoint(bsEntry.dt, yrRev, yrNi, assets, equity);
    if (pt) dupontYearly.push(pt);
  }

  const dupont = dupontQuarterly.length || dupontYearly.length
    ? { quarterly: dupontQuarterly.slice(-8), yearly: dupontYearly.slice(-6) }
    : (existingDoc?.dupont || buildDupontFromMetrics(latestQ?.netMarginPct ?? existingDoc?.netMarginPct, roePct, debtRatioPct));

  // 1. Financial Structure (Equity Ratio %, Liabilities Ratio %, Equity Multiplier x)
  const financialStructure = [];
  // 2. Liquidity Ratios (Current Ratio %, Quick/Rapid Ratio %)
  const liquidityRatios = [];
  // 3. Non-operating Income Ratio % & Long-term Investments Ratio %
  const nonOpAndLtInv = [];
  // 6. Cash Conversion Cycle (DIO, DSO, DPO, CCC in days)
  const cccSeries = [];

  const getReceivables = (bs) => {
    const ar = bs.AccountsReceivableNet ?? bs["應收帳款淨額"] ?? 0;
    const arRel = bs.AccountsReceivableDuefromRelatedPartiesNet ?? bs["應收帳款－關係人淨額"] ?? 0;
    const nr = bs.NotesReceivableNet ?? bs["應收票據淨額"] ?? 0;
    const sum = ar + arRel + nr;
    return sum > 0 ? sum : null;
  };
  const getPayables = (bs) => {
    const ap = bs.AccountsPayable ?? bs["應付帳款"] ?? 0;
    const apRel = bs.AccountsPayableToRelatedParties ?? bs["應付帳款－關係人"] ?? 0;
    const np = bs.NotesPayable ?? bs["應付票據"] ?? 0;
    const sum = ap + apRel + np;
    return sum > 0 ? sum : null;
  };
  const getLtInvestments = (bs) => {
    const keys = [
      "InvestmentAccountedForUsingEquityMethod",
      "NonCurrentFinancialAssetsAtFairvalueThroughProfitOrLoss",
      "FinancialAssetsAtFairvalueThroughOtherComprehensiveIncomeNonCurrent",
      "FinancialAssetsAtAmortizedCostNonCurrent",
    ];
    let found = false;
    let total = 0;
    for (const k of keys) {
      if (bs[k] !== undefined && bs[k] !== null) {
        total += bs[k];
        found = true;
      }
    }
    return found ? total : null;
  };

  for (let i = 0; i < sortedBsDates.length; i++) {
    const dt = sortedBsDates[i];
    const bs = bsByDate.get(dt);
    const prevBs = i > 0 ? bsByDate.get(sortedBsDates[i - 1]) : null;
    const inc = incByDate.get(dt) || null;

    const assets = getAssets(bs);
    const liab = getLiab(bs);
    const equity = getEquity(bs);

    if (assets && assets > 0 && liab !== null && equity) {
      financialStructure.push({
        date: dt,
        equityRatioPct: Number(((equity / assets) * 100).toFixed(2)),
        liabilitiesRatioPct: Number(((liab / assets) * 100).toFixed(2)),
        equityMultiplier: Number((assets / equity).toFixed(2)),
      });
    }

    const ca = bs.CurrentAssets ?? bs["流動資產合計"] ?? null;
    const cl = bs.CurrentLiabilities ?? bs["流動負債合計"] ?? null;
    const inv = bs.Inventories ?? bs["存貨"] ?? 0;
    const prepay = bs.Prepayments ?? bs["預付款項"] ?? 0;
    if (ca !== null && cl && cl > 0) {
      liquidityRatios.push({
        date: dt,
        currentRatioPct: Number(((ca / cl) * 100).toFixed(1)),
        quickRatioPct: Number((((ca - inv - prepay) / cl) * 100).toFixed(1)),
      });
    }

    const ltInv = getLtInvestments(bs);
    const ltInvestmentsRatioPct = assets && assets > 0 && ltInv !== null
      ? Number(((ltInv / assets) * 100).toFixed(2))
      : null;
    let nonOpIncomeRatioPct = null;
    if (inc) {
      const nonOp = inc.TotalNonoperatingIncomeAndExpense ?? inc["營業外收入及支出"] ?? null;
      const preTax = inc.PreTaxIncome ?? inc["稅前淨利（淨損）"] ?? null;
      if (nonOp !== null && preTax && Math.abs(preTax) > 1e-6) {
        nonOpIncomeRatioPct = Number(((nonOp / Math.abs(preTax)) * 100).toFixed(2));
      }
    }
    if (nonOpIncomeRatioPct !== null || ltInvestmentsRatioPct !== null) {
      nonOpAndLtInv.push({ date: dt, nonOpIncomeRatioPct, ltInvestmentsRatioPct });
    }

    if (inc) {
      const rev = inc.Revenue ?? inc["營業收入合計"] ?? inc["營業收入"] ?? null;
      const cogs = inc.CostOfGoodsSold ?? inc["營業成本"] ?? null;
      const currInv = bs.Inventories ?? bs["存貨"] ?? null;
      const prevInv = prevBs ? (prevBs.Inventories ?? prevBs["存貨"] ?? null) : null;
      const avgInv = currInv !== null ? (prevInv !== null ? (currInv + prevInv) / 2 : currInv) : null;

      const currAr = getReceivables(bs);
      const prevAr = prevBs ? getReceivables(prevBs) : null;
      const avgAr = currAr !== null ? (prevAr !== null ? (currAr + prevAr) / 2 : currAr) : null;

      const currAp = getPayables(bs);
      const prevAp = prevBs ? getPayables(prevBs) : null;
      const avgAp = currAp !== null ? (prevAp !== null ? (currAp + prevAp) / 2 : currAp) : null;

      if (rev && rev > 0 && cogs && cogs > 0 && (avgInv !== null || avgAr !== null)) {
        const dio = avgInv !== null ? Number(((avgInv / cogs) * 90).toFixed(1)) : 0;
        const dso = avgAr !== null ? Number(((avgAr / rev) * 90).toFixed(1)) : 0;
        const dpo = avgAp !== null ? Number(((avgAp / cogs) * 90).toFixed(1)) : 0;
        const ccc = Number((dio + dso - dpo).toFixed(1));
        cccSeries.push({ date: dt, dio, dso, dpo, ccc });
      }
    }
  }

  // 4b. Return on Invested Capital (ROIC = NOPAT / Invested Capital)
  //   NOPAT            = Operating Income × (1 − effective tax rate)
  //   Effective tax    = Income Tax / Pre-tax Income, clamped to [0, 40%]; 20% TW statutory fallback
  //   Invested Capital = Total Equity + Interest-bearing Debt − Cash & Equivalents
  const ROIC_STATUTORY_TAX = 0.2;
  // Each row is stored under both its English type and Chinese origin_name (same value) — pick one.
  const ROIC_DEBT_KEYS = [
    ["ShorttermBorrowings", "短期借款"],
    ["ShortTermNotesAndBillsPayable", "應付短期票券"],
    ["LongtermLiabilitiesCurrentPortion", "一年或一營業週期內到期長期負債"],
    ["BondsPayable", "應付公司債"],
    ["LongtermBorrowings", "長期借款"],
    ["CurrentLeaseLiabilities", "租賃負債－流動"],
    ["NoncurrentLeaseLiabilities", "租賃負債－非流動"],
  ];
  const getInterestBearingDebt = (bs) =>
    ROIC_DEBT_KEYS.reduce((s, [en, zh]) => s + (bs[en] ?? bs[zh] ?? 0), 0);
  const getInvestedCapital = (bs) => {
    if (!bs) return null;
    const equity = getEquity(bs);
    if (equity === null || equity === undefined) return null;
    const cash = bs.CashAndCashEquivalents ?? bs["現金及約當現金"] ?? 0;
    const ic = equity + getInterestBearingDebt(bs) - cash;
    return ic > 0 ? ic : null;
  };
  const effectiveTaxRate = (tax, preTax) => {
    if (tax === null || tax === undefined || !preTax || preTax <= 0) return ROIC_STATUTORY_TAX;
    return Math.min(0.4, Math.max(0, tax / preTax));
  };
  const roicQuarters = [];
  for (const dt of sortedIncDates) {
    const inc = incByDate.get(dt);
    const op = inc.OperatingIncome ?? inc["營業利益（損失）"] ?? null;
    if (op === null) continue;
    const preTax = inc.PreTaxIncome ?? inc["稅前淨利（淨損）"] ?? null;
    const tax = inc.TAX ?? inc.IncomeTaxExpense ?? inc["所得稅費用（利益）"] ?? null;
    roicQuarters.push({ dt, op, preTax, tax, ic: getInvestedCapital(bsByDate.get(dt)) });
  }
  const roicSeries = [];
  for (let i = 0; i < roicQuarters.length; i++) {
    const q = roicQuarters[i];
    if (!q.ic) continue;
    const prevIc = i > 0 ? roicQuarters[i - 1].ic : null;
    const avgIc = prevIc ? (q.ic + prevIc) / 2 : q.ic;
    const nopatQ = q.op * (1 - effectiveTaxRate(q.tax, q.preTax));
    const roicPct = Number(((nopatQ * 4 / avgIc) * 100).toFixed(2));

    let ttmRoicPct = null;
    const win = roicQuarters.slice(Math.max(0, i - 3), i + 1);
    const consecutive = win.length === 4
      && (new Date(win[3].dt) - new Date(win[0].dt)) / 86400000 < 300;
    if (consecutive) {
      const opSum = win.reduce((s, w) => s + w.op, 0);
      const preTaxSum = win.reduce((s, w) => s + (w.preTax ?? 0), 0);
      const taxSum = win.every((w) => w.tax !== null && w.tax !== undefined)
        ? win.reduce((s, w) => s + w.tax, 0)
        : null;
      const startIc = i >= 4 ? roicQuarters[i - 4].ic : null;
      const ttmIc = startIc ? (q.ic + startIc) / 2 : q.ic;
      const nopatTtm = opSum * (1 - effectiveTaxRate(taxSum, preTaxSum));
      ttmRoicPct = Number(((nopatTtm / ttmIc) * 100).toFixed(2));
    }
    roicSeries.push({
      date: q.dt,
      roicPct,
      ttmRoicPct,
      nopatBn: Number((nopatQ / 1e8).toFixed(2)),
      investedCapitalBn: Number((q.ic / 1e8).toFixed(2)),
    });
  }
  const lastRoic = roicSeries[roicSeries.length - 1] || null;
  const roicPctLatest = lastRoic ? (lastRoic.ttmRoicPct ?? lastRoic.roicPct) : null;

  // 5. Cash Flow Analysis (de-cumulate Taiwan IFRS YTD statements into standalone quarters, in 億 TWD)
  const cfByDate = new Map();
  for (const r of rawCf) {
    const dt = String(r.date || "").slice(0, 10);
    if (!dt) continue;
    if (!cfByDate.has(dt)) cfByDate.set(dt, {});
    const val = parseNum(r.value);
    if (val !== null) {
      cfByDate.get(dt)[r.type] = val;
      if (r.origin_name) cfByDate.get(dt)[r.origin_name] = val;
    }
  }
  const sortedCfDates = [...cfByDate.keys()].sort();
  const prevYtdByYear = new Map();
  const cashFlowSeries = [];
  for (const dt of sortedCfDates) {
    const yr = dt.slice(0, 4);
    const month = Number(dt.slice(5, 7));
    const a = cfByDate.get(dt);
    const opYtd = a.CashFlowsFromOperatingActivities ?? a.NetCashInflowFromOperatingActivities ?? a["營業活動之淨現金流入（流出）"] ?? null;
    const invYtd = a.CashProvidedByInvestingActivities ?? a["投資活動之淨現金流入（流出）"] ?? null;
    const finYtd = a.CashFlowsProvidedFromFinancingActivities ?? a["籌資活動之淨現金流入（流出）"] ?? null;
    if (opYtd === null && invYtd === null) continue;

    const prev = prevYtdByYear.get(yr) || null;
    let opQ = opYtd;
    let invQ = invYtd;
    let finQ = finYtd;
    if (month > 3 && prev && prev.month < month) {
      opQ = opYtd !== null && prev.opYtd !== null ? opYtd - prev.opYtd : opYtd;
      invQ = invYtd !== null && prev.invYtd !== null ? invYtd - prev.invYtd : invYtd;
      finQ = finYtd !== null && prev.finYtd !== null ? finYtd - prev.finYtd : finYtd;
    }
    prevYtdByYear.set(yr, { month, opYtd, invYtd, finYtd });

    // Skip mid-year entry if we didn't have its prior quarter to de-cumulate accurately
    if (month > 3 && (!prev || prev.month >= month)) continue;

    const inc = incByDate.get(dt);
    const niRaw = inc ? (inc.IncomeAfterTaxes ?? inc["本期淨利（淨損）"] ?? null) : null;
    const operatingBn = opQ !== null ? Number((opQ / 1e8).toFixed(2)) : null;
    const investingBn = invQ !== null ? Number((invQ / 1e8).toFixed(2)) : null;
    const financingBn = finQ !== null ? Number((finQ / 1e8).toFixed(2)) : null;
    const freeCashFlowBn = operatingBn !== null && investingBn !== null
      ? Number((operatingBn + investingBn).toFixed(2))
      : null;
    const netIncomeBn = niRaw !== null ? Number((niRaw / 1e8).toFixed(2)) : null;
    const opMinusNetIncomeBn = operatingBn !== null && netIncomeBn !== null
      ? Number((operatingBn - netIncomeBn).toFixed(2))
      : null;

    cashFlowSeries.push({
      date: dt,
      operatingBn,
      investingBn,
      financingBn,
      freeCashFlowBn,
      netIncomeBn,
      opMinusNetIncomeBn,
    });
  }

  // Annual Dividends
  const divByYear = new Map();
  for (const r of rawDiv) {
    const dt = String(r.date || "").slice(0, 10);
    if (!dt) continue;
    const year = Number(dt.slice(0, 4));
    const entry = divByYear.get(year) || { year, cashDividend: 0, stockDividend: 0 };
    entry.cashDividend = Number(
      (entry.cashDividend + (parseNum(r.CashEarningsDistribution) || 0) + (parseNum(r.CashStatutorySurplus) || 0)).toFixed(3),
    );
    entry.stockDividend = Number(
      (entry.stockDividend + (parseNum(r.StockEarningsDistribution) || 0) + (parseNum(r.StockStatutorySurplus) || 0)).toFixed(3),
    );
    divByYear.set(year, entry);
  }
  const annualDividends = [...divByYear.values()].sort((a, b) => a.year - b.year).slice(-5);
  const latestDiv = annualDividends[annualDividends.length - 1] || null;
  let streak = 0;
  for (let i = annualDividends.length - 1; i >= 0; i--) {
    if (annualDividends[i].cashDividend > 0) streak += 1;
    else break;
  }

  // 7. Evaluation Index (5 earnings-quality warning indices vs. prior 1–2yr same-quarter avg)
  const evalRawByDate = new Map();
  for (const dt of sortedIncDates) {
    const inc = incByDate.get(dt);
    const bs = bsByDate.get(dt) || null;
    const rev = inc.Revenue ?? inc["營業收入合計"] ?? inc["營業收入"] ?? null;
    const gp = inc.GrossProfit ?? inc["營業毛利（毛損）淨額"] ?? inc["營業毛利（毛損）"] ?? null;
    const sga = inc.OperatingExpenses ?? inc["營業費用"] ?? null;
    const inv = bs ? (bs.Inventories ?? bs["存貨"] ?? null) : null;
    const ar = bs ? getReceivables(bs) : null;
    const ap = bs ? getPayables(bs) : null;
    if (rev && rev > 0) {
      evalRawByDate.set(dt, { rev, gp, sga, inv, ar, ap });
    }
  }
  const growthPctVsPrior = (currVal, priorVals) => {
    const valid = priorVals.filter((v) => v !== null && v !== undefined && v > 0);
    if (!currVal || currVal <= 0 || !valid.length) return null;
    const avg = valid.reduce((a, b) => a + b, 0) / valid.length;
    return ((currVal / avg) - 1) * 100;
  };
  const evaluationIndex = [];
  for (const dt of [...evalRawByDate.keys()].sort()) {
    const yr = Number(dt.slice(0, 4));
    const md = dt.slice(5);
    const curr = evalRawByDate.get(dt);
    const priors = [evalRawByDate.get(`${yr - 1}-${md}`), evalRawByDate.get(`${yr - 2}-${md}`)].filter(Boolean);
    if (!priors.length) continue;
    const revG = growthPctVsPrior(curr.rev, priors.map((p) => p.rev));
    if (revG === null) continue;
    const invG = growthPctVsPrior(curr.inv, priors.map((p) => p.inv));
    const arG = growthPctVsPrior(curr.ar, priors.map((p) => p.ar));
    const gpG = growthPctVsPrior(curr.gp, priors.map((p) => p.gp));
    const sgaG = growthPctVsPrior(curr.sga, priors.map((p) => p.sga));
    const apG = growthPctVsPrior(curr.ap, priors.map((p) => p.ap));
    evaluationIndex.push({
      date: dt,
      inventoryIndex: invG !== null ? Number((invG - revG).toFixed(2)) : null,
      receivableIndex: arG !== null ? Number((arG - revG).toFixed(2)) : null,
      grossProfitIndex: gpG !== null ? Number((revG - gpG).toFixed(2)) : null,
      sgaIndex: sgaG !== null ? Number((sgaG - revG).toFixed(2)) : null,
      payableIndex: apG !== null ? Number((revG - apG).toFixed(2)) : null,
    });
  }

  // 8. Investment Strategy / Expected Price Range (External Shareholder ROE model)
  const priceRangeByYear = new Map();
  for (const d of dailyNorm) {
    if (!d.date || d.close <= 0) continue;
    const yr = Number(d.date.slice(0, 4));
    const hi = d.high > 0 ? d.high : d.close;
    const lo = d.low > 0 ? d.low : d.close;
    const cur = priceRangeByYear.get(yr);
    if (!cur) {
      priceRangeByYear.set(yr, { highPrice: hi, lowPrice: lo });
    } else {
      cur.highPrice = Math.max(cur.highPrice, hi);
      cur.lowPrice = Math.min(cur.lowPrice, lo);
    }
  }
  const yearlyRoeMap = new Map();
  for (const pt of dupontYearly) {
    yearlyRoeMap.set(Number(pt.date.slice(0, 4)), pt.roe);
  }
  const latestYrNum = latestBsDate ? Number(latestBsDate.slice(0, 4)) : now.getUTCFullYear();
  if (!yearlyRoeMap.has(latestYrNum) && roePct !== null && roePct > 0) {
    yearlyRoeMap.set(latestYrNum, roePct);
  }

  const expectedRoeYearly = [];
  for (const yr of [...priceRangeByYear.keys()].sort((a, b) => a - b)) {
    const pr = priceRangeByYear.get(yr);
    const yrRoe = yearlyRoeMap.get(yr);
    const bsEntry = bsByYear.get(String(yr));
    if (!yrRoe || yrRoe <= 0 || !pr || pr.highPrice <= 0 || pr.lowPrice <= 0) continue;
    let bv = null;
    if (bsEntry?.bs) {
      const parentEq = bsEntry.bs.EquityAttributableToOwnersOfParent ?? getEquity(bsEntry.bs);
      const capStock = bsEntry.bs.CapitalStock ?? bsEntry.bs.OrdinaryShare ?? bsEntry.bs["股本合計"] ?? bsEntry.bs["普通股股本"] ?? null;
      if (parentEq && parentEq > 0 && capStock && capStock > 0) {
        bv = Number(((parentEq / capStock) * 10).toFixed(2));
      }
    }
    if ((!bv || bv <= 0) && yr === latestYrNum && closePrice && pbRatio && pbRatio > 0) {
      bv = Number((closePrice / pbRatio).toFixed(2));
    }
    if (!bv || bv <= 0) continue;
    const highExpectedRoePct = Number(((yrRoe * bv) / pr.highPrice).toFixed(2));
    const lowExpectedRoePct = Number(((yrRoe * bv) / pr.lowPrice).toFixed(2));
    if (highExpectedRoePct > 0 && lowExpectedRoePct > 0) {
      expectedRoeYearly.push({
        year: yr,
        roePct: Number(yrRoe.toFixed(2)),
        highPrice: Number(pr.highPrice.toFixed(2)),
        lowPrice: Number(pr.lowPrice.toFixed(2)),
        bookValue: bv,
        highExpectedRoePct,
        lowExpectedRoePct,
      });
    }
  }

  let liveExpectedPriceRange = null;
  if (expectedRoeYearly.length) {
    const avgHigh = expectedRoeYearly.reduce((s, r) => s + r.highExpectedRoePct, 0) / expectedRoeYearly.length;
    const avgLow = expectedRoeYearly.reduce((s, r) => s + r.lowExpectedRoePct, 0) / expectedRoeYearly.length;
    const lastYr = expectedRoeYearly[expectedRoeYearly.length - 1];
    liveExpectedPriceRange = {
      expectedHigh: avgHigh > 0 ? Number(((lastYr.roePct / avgHigh) * lastYr.bookValue).toFixed(2)) : null,
      expectedLow: avgLow > 0 ? Number(((lastYr.roePct / avgLow) * lastYr.bookValue).toFixed(2)) : null,
      avgHighExpectedRoePct: Number(avgHigh.toFixed(2)),
      avgLowExpectedRoePct: Number(avgLow.toFixed(2)),
      latestRoePct: lastYr.roePct,
      latestBookValue: lastYr.bookValue,
      yearly: expectedRoeYearly.slice(-6),
    };
  }

  const fallbackExtended = buildExtendedAnalyticsFromMetrics({
    industry,
    closePrice,
    pbRatio,
    roePct,
    debtRatioPct,
    netMarginPct: latestQ?.netMarginPct ?? existingDoc?.netMarginPct,
    operatingMarginPct: latestQ?.operatingMarginPct ?? existingDoc?.operatingMarginPct,
    monthlyRevenue: monthlyRevenue.length ? monthlyRevenue : (existingDoc?.monthlyRevenue || []),
  });

  return {
    symbol: cleanSymbol,
    name,
    market,
    industry,
    latestTradeDate,
    closePrice,
    spread,
    peRatio,
    pbRatio,
    dividendYieldPct,
    high52w,
    low52w,
    return1mPct,
    return3mPct,
    revenueYoyPct: latestRevEntry?.yoyPct ?? existingDoc?.revenueYoyPct ?? null,
    revenueMomPct: latestRevEntry?.momPct ?? existingDoc?.revenueMomPct ?? null,
    grossMarginPct: latestQ?.grossMarginPct ?? existingDoc?.grossMarginPct ?? null,
    operatingMarginPct: latestQ?.operatingMarginPct ?? existingDoc?.operatingMarginPct ?? null,
    netMarginPct: latestQ?.netMarginPct ?? existingDoc?.netMarginPct ?? null,
    roePct,
    roicPct: roicPctLatest ?? existingDoc?.roicPct ?? null,
    roicIsApprox: false,
    roicSeries: roicSeries.length ? roicSeries.slice(-12) : (existingDoc?.roicSeries || []),
    debtRatioPct,
    ttmEps,
    latestCashDividend: latestDiv?.cashDividend ?? existingDoc?.latestCashDividend ?? null,
    dividendStreakYears: streak || existingDoc?.dividendStreakYears || 0,
    dailyPrices: dailyPrices.length ? dailyPrices : (existingDoc?.dailyPrices || []),
    monthlyRevenue: monthlyRevenue.length ? monthlyRevenue : (existingDoc?.monthlyRevenue || []),
    quarterlyFinancials: quarterlyFinancials.length
      ? quarterlyFinancials.map(({ _netIncome, ...rest }) => rest)
      : (existingDoc?.quarterlyFinancials || []),
    dupont,
    financialStructure: financialStructure.length
      ? financialStructure.slice(-12)
      : (existingDoc?.financialStructure?.length ? existingDoc.financialStructure : fallbackExtended.financialStructure),
    liquidityRatios: liquidityRatios.length
      ? liquidityRatios.slice(-12)
      : (existingDoc?.liquidityRatios?.length ? existingDoc.liquidityRatios : fallbackExtended.liquidityRatios),
    nonOpAndLtInv: nonOpAndLtInv.length
      ? nonOpAndLtInv.slice(-12)
      : (existingDoc?.nonOpAndLtInv?.length ? existingDoc.nonOpAndLtInv : fallbackExtended.nonOpAndLtInv),
    cashFlowSeries: cashFlowSeries.length
      ? cashFlowSeries.slice(-12)
      : (existingDoc?.cashFlowSeries?.length ? existingDoc.cashFlowSeries : fallbackExtended.cashFlowSeries),
    cccSeries: cccSeries.length
      ? cccSeries.slice(-12)
      : (existingDoc?.cccSeries?.length ? existingDoc.cccSeries : fallbackExtended.cccSeries),
    capitalStructure: liveCapitalStructure.length
      ? liveCapitalStructure
      : (existingDoc?.capitalStructure?.length ? existingDoc.capitalStructure : fallbackExtended.capitalStructure),
    evaluationIndex: evaluationIndex.length
      ? evaluationIndex.slice(-12)
      : (existingDoc?.evaluationIndex?.length ? existingDoc.evaluationIndex : fallbackExtended.evaluationIndex),
    expectedPriceRange: liveExpectedPriceRange
      || (existingDoc?.expectedPriceRange?.yearly?.length ? existingDoc.expectedPriceRange : fallbackExtended.expectedPriceRange),
    annualDividends: annualDividends.length ? annualDividends : (existingDoc?.annualDividends || []),
    dailyPricesLive: dailyPrices.length > 0 || Boolean(existingDoc?.dailyPricesLive),
    fundamentalsLive: true,
    source: "live",
    updatedAt: new Date().toISOString(),
  };
}

async function refreshTrackedFromOpenApi(existingStocks) {
  const [twsePriceRes, twseValRes, tpexPriceRes, tpexValRes] = await Promise.allSettled([
    fetchJsonWithTimeout("https://openapi.twse.com.tw/v1/exchangeReport/STOCK_DAY_ALL", 10000),
    fetchJsonWithTimeout("https://openapi.twse.com.tw/v1/exchangeReport/BWIBBU_ALL", 10000),
    fetchJsonWithTimeout("https://www.tpex.org.tw/openapi/v1/tpex_mainboard_daily_close_quotes", 10000),
    fetchJsonWithTimeout("https://www.tpex.org.tw/openapi/v1/tpex_mainboard_peratio_analysis", 10000),
  ]);

  const priceBySym = new Map();
  if (twsePriceRes.status === "fulfilled" && Array.isArray(twsePriceRes.value)) {
    for (const r of twsePriceRes.value) {
      const sym = String(r.Code || "").trim();
      const close = parseNum(r.ClosingPrice);
      if (sym && close && close > 0) {
        priceBySym.set(sym, {
          tradeDate: parseRocDate(r.Date),
          close,
          open: parseNum(r.OpeningPrice) || close,
          high: parseNum(r.HighestPrice) || close,
          low: parseNum(r.LowestPrice) || close,
          spread: parseNum(r.Change) ?? 0,
          volume: parseNum(r.TradeVolume) ?? 0,
        });
      }
    }
  }
  if (tpexPriceRes.status === "fulfilled" && Array.isArray(tpexPriceRes.value)) {
    for (const r of tpexPriceRes.value) {
      const sym = String(r.SecuritiesCompanyCode || "").trim();
      const close = parseNum(r.Close);
      if (sym && close && close > 0) {
        priceBySym.set(sym, {
          tradeDate: parseRocDate(r.Date),
          close,
          open: parseNum(r.Open) || close,
          high: parseNum(r.High) || close,
          low: parseNum(r.Low) || close,
          spread: parseNum(r.Change) ?? 0,
          volume: parseNum(r.TradingShares) ?? 0,
        });
      }
    }
  }

  const valBySym = new Map();
  if (twseValRes.status === "fulfilled" && Array.isArray(twseValRes.value)) {
    for (const r of twseValRes.value) {
      const sym = String(r.Code || "").trim();
      if (sym) {
        valBySym.set(sym, {
          peRatio: parseNum(r.PEratio),
          pbRatio: parseNum(r.PBratio),
          dividendYieldPct: parseNum(r.DividendYield),
        });
      }
    }
  }
  if (tpexValRes.status === "fulfilled" && Array.isArray(tpexValRes.value)) {
    for (const r of tpexValRes.value) {
      const sym = String(r.SecuritiesCompanyCode || "").trim();
      if (sym) {
        valBySym.set(sym, {
          peRatio: parseNum(r.PriceEarningRatio),
          pbRatio: parseNum(r.PriceBookRatio),
          dividendYieldPct: parseNum(r.YieldRatio),
        });
      }
    }
  }

  const updates = [];
  const nowIso = new Date().toISOString();

  for (const stock of existingStocks) {
    const p = priceBySym.get(stock.symbol);
    const v = valBySym.get(stock.symbol);
    if (!p && !v) continue;

    const updated = { ...stock, updatedAt: nowIso, source: "live" };
    if (p) {
      updated.closePrice = p.close;
      updated.spread = p.spread;
      if (p.tradeDate) {
        updated.latestTradeDate = p.tradeDate;
        const series = Array.isArray(stock.dailyPrices) ? [...stock.dailyPrices] : [];
        const existingIdx = series.findIndex((b) => b.tradeDate === p.tradeDate);
        const newBar = {
          tradeDate: p.tradeDate,
          open: p.open,
          high: p.high,
          low: p.low,
          close: p.close,
          volume: p.volume,
          spread: p.spread,
        };
        if (existingIdx >= 0) {
          series[existingIdx] = newBar;
        } else {
          series.push(newBar);
        }
        series.sort((a, b) => String(a.tradeDate).localeCompare(String(b.tradeDate)));
        updated.dailyPrices = series.slice(-250);
        updated.high52w = Math.max(...updated.dailyPrices.map((b) => b.high));
        updated.low52w = Math.min(...updated.dailyPrices.map((b) => b.low));
      }
    }
    if (v) {
      if (v.peRatio !== null) updated.peRatio = v.peRatio;
      if (v.pbRatio !== null) updated.pbRatio = v.pbRatio;
      if (v.dividendYieldPct !== null) updated.dividendYieldPct = v.dividendYieldPct;
    }
    updates.push({ symbol: stock.symbol, patch: updated });
  }

  if (updates.length > 0) {
    await stockStore.mergeStocksBatch(updates);
  }
  return updates.length;
}

// ── Whole-Market TWSE + TPEx OpenAPI Catalog (In-Memory, Zero FinMind Quota) ─

const CATALOG_TTL_MS = 30 * 60 * 1000;
const COMMON_STOCK_SYMBOL_RE = /^[1-9][0-9]{3}$/;
let marketCatalogCache = { map: new Map(), fetchedAt: 0, inFlight: null };

async function fetchWholeMarketCatalogFromOpenApi() {
  const [
    twseInfoRes,
    tpexInfoRes,
    twsePriceRes,
    twseValRes,
    tpexPriceRes,
    tpexValRes,
    twseRevRes,
    tpexRevRes,
    twseIncRes,
    twseBsRes,
    tpexIncRes,
    tpexBsRes,
  ] = await Promise.allSettled([
    fetchJsonWithTimeout("https://openapi.twse.com.tw/v1/opendata/t187ap03_L", 25000),
    fetchJsonWithTimeout("https://www.tpex.org.tw/openapi/v1/mopsfin_t187ap03_O", 25000),
    fetchJsonWithTimeout("https://openapi.twse.com.tw/v1/exchangeReport/STOCK_DAY_ALL", 25000),
    fetchJsonWithTimeout("https://openapi.twse.com.tw/v1/exchangeReport/BWIBBU_ALL", 25000),
    fetchJsonWithTimeout("https://www.tpex.org.tw/openapi/v1/tpex_mainboard_daily_close_quotes", 25000),
    fetchJsonWithTimeout("https://www.tpex.org.tw/openapi/v1/tpex_mainboard_peratio_analysis", 25000),
    fetchJsonWithTimeout("https://openapi.twse.com.tw/v1/opendata/t187ap05_L", 25000),
    fetchJsonWithTimeout("https://www.tpex.org.tw/openapi/v1/mopsfin_t187ap05_O", 25000),
    fetchJsonWithTimeout("https://openapi.twse.com.tw/v1/opendata/t187ap06_L_ci", 25000),
    fetchJsonWithTimeout("https://openapi.twse.com.tw/v1/opendata/t187ap07_L_ci", 25000),
    fetchJsonWithTimeout("https://www.tpex.org.tw/openapi/v1/mopsfin_t187ap06_O_ci", 25000),
    fetchJsonWithTimeout("https://www.tpex.org.tw/openapi/v1/mopsfin_t187ap07_O_ci", 25000),
  ]);

  const map = new Map();
  const nowIso = new Date().toISOString();

  const ensureEntry = (symbol, market) => {
    if (!COMMON_STOCK_SYMBOL_RE.test(symbol)) return null;
    let entry = map.get(symbol);
    if (!entry) {
      entry = {
        symbol,
        name: symbol,
        market,
        industry: "",
        latestTradeDate: null,
        closePrice: null,
        spread: null,
        peRatio: null,
        pbRatio: null,
        dividendYieldPct: null,
        high52w: null,
        low52w: null,
        return1mPct: null,
        return3mPct: null,
        revenueYoyPct: null,
        revenueMomPct: null,
        grossMarginPct: null,
        operatingMarginPct: null,
        netMarginPct: null,
        roePct: null,
        roicPct: null,
        roicIsApprox: false,
        debtRatioPct: null,
        ttmEps: null,
        latestCashDividend: null,
        dividendStreakYears: null,
        dupont: { quarterly: [], yearly: [] },
        dailyPrices: [],
        monthlyRevenue: [],
        quarterlyFinancials: [],
        annualDividends: [],
        source: "openapi-catalog",
        fundamentalsLive: false,
        dailyPricesLive: false,
        updatedAt: nowIso,
      };
      map.set(symbol, entry);
    }
    return entry;
  };

  if (twseInfoRes.status === "fulfilled" && Array.isArray(twseInfoRes.value)) {
    for (const r of twseInfoRes.value) {
      const sym = String(r["公司代號"] || "").trim();
      const entry = ensureEntry(sym, "上市");
      if (!entry) continue;
      const name = String(r["公司簡稱"] || r["公司名稱"] || "").trim();
      if (name) entry.name = name;
    }
  }
  if (tpexInfoRes.status === "fulfilled" && Array.isArray(tpexInfoRes.value)) {
    for (const r of tpexInfoRes.value) {
      const sym = String(r.SecuritiesCompanyCode || "").trim();
      const entry = ensureEntry(sym, "上櫃");
      if (!entry) continue;
      const name = String(r.CompanyAbbreviation || r.CompanyName || "").trim();
      if (name) entry.name = name;
    }
  }

  const applyRevenue = (res, market) => {
    if (res.status !== "fulfilled" || !Array.isArray(res.value)) return;
    for (const r of res.value) {
      const sym = String(r["公司代號"] || "").trim();
      const entry = ensureEntry(sym, market);
      if (!entry) continue;
      const name = String(r["公司名稱"] || "").trim();
      if (name && entry.name === sym) entry.name = name;
      const ind = String(r["產業別"] || "").trim();
      if (ind && !/^\d+$/.test(ind)) entry.industry = ind;
      const yoy = parseNum(r["營業收入-去年同月增減(%)"]);
      const mom = parseNum(r["營業收入-上月比較增減(%)"]);
      if (yoy !== null) entry.revenueYoyPct = Number(yoy.toFixed(2));
      if (mom !== null) entry.revenueMomPct = Number(mom.toFixed(2));
    }
  };
  applyRevenue(twseRevRes, "上市");
  applyRevenue(tpexRevRes, "上櫃");

  if (twsePriceRes.status === "fulfilled" && Array.isArray(twsePriceRes.value)) {
    for (const r of twsePriceRes.value) {
      const sym = String(r.Code || "").trim();
      const entry = map.get(sym);
      if (!entry) continue;
      const close = parseNum(r.ClosingPrice);
      if (close && close > 0) {
        entry.closePrice = close;
        entry.spread = parseNum(r.Change) ?? 0;
        const td = parseRocDate(r.Date);
        if (td) entry.latestTradeDate = td;
      }
      const name = String(r.Name || "").trim();
      if (name && entry.name === sym) entry.name = name;
    }
  }
  if (tpexPriceRes.status === "fulfilled" && Array.isArray(tpexPriceRes.value)) {
    for (const r of tpexPriceRes.value) {
      const sym = String(r.SecuritiesCompanyCode || "").trim();
      const entry = map.get(sym);
      if (!entry) continue;
      const close = parseNum(r.Close);
      if (close && close > 0) {
        entry.closePrice = close;
        entry.spread = parseNum(r.Change) ?? 0;
        const td = parseRocDate(r.Date);
        if (td) entry.latestTradeDate = td;
      }
      const name = String(r.CompanyName || "").trim();
      if (name && entry.name === sym) entry.name = name;
    }
  }

  if (twseValRes.status === "fulfilled" && Array.isArray(twseValRes.value)) {
    for (const r of twseValRes.value) {
      const sym = String(r.Code || "").trim();
      const entry = map.get(sym);
      if (!entry) continue;
      const pe = parseNum(r.PEratio);
      const pb = parseNum(r.PBratio);
      const yld = parseNum(r.DividendYield);
      if (pe !== null) entry.peRatio = pe;
      if (pb !== null) entry.pbRatio = pb;
      if (yld !== null) entry.dividendYieldPct = yld;
    }
  }
  if (tpexValRes.status === "fulfilled" && Array.isArray(tpexValRes.value)) {
    for (const r of tpexValRes.value) {
      const sym = String(r.SecuritiesCompanyCode || "").trim();
      const entry = map.get(sym);
      if (!entry) continue;
      const pe = parseNum(r.PriceEarningRatio);
      const pb = parseNum(r.PriceBookRatio);
      const yld = parseNum(r.YieldRatio);
      if (pe !== null) entry.peRatio = pe;
      if (pb !== null) entry.pbRatio = pb;
      if (yld !== null) entry.dividendYieldPct = yld;
    }
  }

  // Bulk fundamentals from TWSE/TPEx _ci statements (zero extra HTTP calls):
  //   Fills ROIC% (approx), ROE%, ROA%, ROS%, ATO%, EM, Debt%, Curr%, margins & annualized EPS
  //   for all ~1,956 _ci stocks until exact FinMind sync overrides them.
  const bulkEffTax = (tax, pt) => {
    if (tax === null || tax === undefined || pt === null || pt === undefined || pt <= 0) return 0.2;
    return Math.min(0.4, Math.max(0, tax / pt));
  };
  const qEndDate = (rocYr, q) => {
    const yr = parseNum(rocYr);
    if (!yr || !q || q < 1 || q > 4) return null;
    const adYr = yr < 1900 ? yr + 1911 : yr;
    const mmdd = ["03-31", "06-30", "09-30", "12-31"][q - 1];
    return `${adYr}-${mmdd}`;
  };
  const applyBulkFinancials = (incRows, bsRows, symKey, yearKey, quarterKey) => {
    if (!Array.isArray(incRows) || !Array.isArray(bsRows)) return;
    const bsBySym = new Map();
    for (const r of bsRows) {
      const sym = String(r[symKey] || "").trim();
      if (sym) bsBySym.set(sym, r);
    }
    for (const r of incRows) {
      const sym = String(r[symKey] || "").trim();
      const entry = map.get(sym);
      if (!entry) continue;
      const b = bsBySym.get(sym);
      if (!b) continue;
      const q = parseNum(r[quarterKey]);
      if (!q || q < 1 || q > 4) continue;
      const annFactor = 4 / q;
      const periodDate = qEndDate(r[yearKey], q) || `${new Date().getUTCFullYear()}-Q${q}`;

      const rev = parseNum(r["營業收入"]);
      const gp = parseNum(r["營業毛利（毛損）淨額"]) ?? parseNum(r["營業毛利（毛損）"]);
      const op = parseNum(r["營業利益（損失）"]);
      const pt = parseNum(r["稅前淨利（淨損）"]);
      const tx = parseNum(r["所得稅費用（利益）"]);
      const ni = parseNum(r["本期淨利（淨損）"]);
      const eps = parseNum(r["基本每股盈餘（元）"]);

      const ca = parseNum(b["流動資產"]);
      const assets = parseNum(b["資產總計"]);
      const cl = parseNum(b["流動負債"]);
      const ncl = parseNum(b["非流動負債"]) ?? 0;
      const liab = parseNum(b["負債總計"]);
      const eq = parseNum(b["權益總計"]);

      if (op !== null && eq !== null && eq + ncl > 0) {
        const nopatAnn = op * (1 - bulkEffTax(tx, pt)) * annFactor;
        const val = Number(((nopatAnn / (eq + ncl)) * 100).toFixed(2));
        if (Number.isFinite(val)) {
          entry.roicPct = val;
          entry.roicIsApprox = true;
        }
      }
      if (rev && rev > 0) {
        if (gp !== null) entry.grossMarginPct = Number(((gp / rev) * 100).toFixed(2));
        if (op !== null) entry.operatingMarginPct = Number(((op / rev) * 100).toFixed(2));
        if (ni !== null) entry.netMarginPct = Number(((ni / rev) * 100).toFixed(2));
      }
      if (eps !== null) {
        entry.ttmEps = Number((eps * annFactor).toFixed(2));
      }
      if (assets && assets > 0) {
        if (liab !== null) {
          entry.debtRatioPct = Number(((liab / assets) * 100).toFixed(2));
        }
      }
      if (ca !== null && cl && cl > 0) {
        entry.currentRatioPct = Number(((ca / cl) * 100).toFixed(1));
      }
      if (ni !== null && eq && eq > 0) {
        entry.roePct = Number((((ni * annFactor) / eq) * 100).toFixed(2));
      }
      if (rev && rev > 0 && ni !== null && assets && assets > 0 && eq && eq > 0) {
        const niAnn = ni * annFactor;
        const revAnn = rev * annFactor;
        entry.dupont = {
          quarterly: [
            {
              date: periodDate,
              roe: Number(((niAnn / eq) * 100).toFixed(2)),
              roa: Number(((niAnn / assets) * 100).toFixed(2)),
              ros: Number(((ni / rev) * 100).toFixed(2)),
              ato: Number(((revAnn / assets) * 100).toFixed(2)),
              equity_multiplier: Number((assets / eq).toFixed(2)),
            },
          ],
          yearly: [],
        };
      }
    }
  };
  if (twseIncRes.status === "fulfilled" && twseBsRes.status === "fulfilled") {
    applyBulkFinancials(twseIncRes.value, twseBsRes.value, "公司代號", "年度", "季別");
  }
  if (tpexIncRes.status === "fulfilled" && tpexBsRes.status === "fulfilled") {
    applyBulkFinancials(tpexIncRes.value, tpexBsRes.value, "SecuritiesCompanyCode", "Year", "Season");
  }

  return map;
}

function mergeCatalogEntry(prev, fresh) {
  if (!prev) return fresh;
  if (!fresh) return prev;
  const hasFreshPrice = fresh.closePrice !== null && fresh.closePrice !== undefined;
  const hasFreshRoic = fresh.roicPct !== null && fresh.roicPct !== undefined;
  const hasFreshDupont = Boolean(fresh.dupont?.quarterly?.length);
  return {
    ...prev,
    ...fresh,
    name: fresh.name && fresh.name !== fresh.symbol ? fresh.name : (prev.name || fresh.name),
    market: fresh.market || prev.market,
    industry: fresh.industry || prev.industry,
    latestTradeDate: hasFreshPrice
      ? (fresh.latestTradeDate || prev.latestTradeDate)
      : (prev.latestTradeDate || fresh.latestTradeDate),
    closePrice: hasFreshPrice ? fresh.closePrice : prev.closePrice,
    spread: hasFreshPrice ? fresh.spread : prev.spread,
    peRatio: fresh.peRatio ?? prev.peRatio,
    pbRatio: fresh.pbRatio ?? prev.pbRatio,
    dividendYieldPct: fresh.dividendYieldPct ?? prev.dividendYieldPct,
    revenueYoyPct: fresh.revenueYoyPct ?? prev.revenueYoyPct,
    revenueMomPct: fresh.revenueMomPct ?? prev.revenueMomPct,
    grossMarginPct: fresh.grossMarginPct ?? prev.grossMarginPct,
    operatingMarginPct: fresh.operatingMarginPct ?? prev.operatingMarginPct,
    netMarginPct: fresh.netMarginPct ?? prev.netMarginPct,
    ttmEps: fresh.ttmEps ?? prev.ttmEps,
    roePct: fresh.roePct ?? prev.roePct,
    debtRatioPct: fresh.debtRatioPct ?? prev.debtRatioPct,
    currentRatioPct: fresh.currentRatioPct ?? prev.currentRatioPct,
    dupont: hasFreshDupont ? fresh.dupont : prev.dupont,
    roicPct: hasFreshRoic ? fresh.roicPct : prev.roicPct,
    roicIsApprox: hasFreshRoic ? Boolean(fresh.roicIsApprox) : Boolean(prev.roicIsApprox),
    updatedAt: fresh.updatedAt || prev.updatedAt,
  };
}

const PARTIAL_CATALOG_TTL_MS = 15 * 1000;
const PARTIAL_RETRY_DELAY_MS = 10 * 1000;
const MAX_PARTIAL_RETRIES = 3;
let partialCatalogRetryTimer = null;
let partialCatalogRetryCount = 0;

function schedulePartialCatalogRetry() {
  if (partialCatalogRetryTimer || partialCatalogRetryCount >= MAX_PARTIAL_RETRIES) return;
  partialCatalogRetryCount += 1;
  partialCatalogRetryTimer = setTimeout(() => {
    partialCatalogRetryTimer = null;
    if (marketCatalogCache.map.size >= 1500) {
      partialCatalogRetryCount = 0;
      return;
    }
    getWholeMarketCatalog({ force: true }).catch(() => {});
  }, PARTIAL_RETRY_DELAY_MS);
  if (typeof partialCatalogRetryTimer.unref === "function") {
    partialCatalogRetryTimer.unref();
  }
}

async function getWholeMarketCatalog({ force = false } = {}) {
  const effectiveTtl = marketCatalogCache.map.size >= 1500 ? CATALOG_TTL_MS : PARTIAL_CATALOG_TTL_MS;
  const fresh =
    !force &&
    marketCatalogCache.map.size > 0 &&
    Date.now() - marketCatalogCache.fetchedAt < effectiveTtl;
  if (fresh) return marketCatalogCache.map;

  if (!marketCatalogCache.inFlight) {
    marketCatalogCache.inFlight = fetchWholeMarketCatalogFromOpenApi()
      .then((map) => {
        if (map.size > 0) {
          const merged = new Map(marketCatalogCache.map);
          for (const [sym, entry] of map.entries()) {
            merged.set(sym, mergeCatalogEntry(merged.get(sym), entry));
          }
          marketCatalogCache.map = merged;
          marketCatalogCache.fetchedAt = Date.now();
          invalidateStocksPayloadCache();
        }
        if (marketCatalogCache.map.size >= 1500) {
          partialCatalogRetryCount = 0;
          if (partialCatalogRetryTimer) {
            clearTimeout(partialCatalogRetryTimer);
            partialCatalogRetryTimer = null;
          }
        } else {
          schedulePartialCatalogRetry();
        }
        return marketCatalogCache.map;
      })
      .catch((err) => {
        console.warn("Whole-market OpenAPI catalog refresh failed:", err?.message || err);
        if (marketCatalogCache.map.size < 1500) {
          schedulePartialCatalogRetry();
        }
        return marketCatalogCache.map;
      })
      .finally(() => {
        marketCatalogCache.inFlight = null;
      });
  }
  return marketCatalogCache.inFlight;
}

function mergeStoredWithCatalog(stored, cat) {
  if (!stored) return cat;
  if (!cat) return stored;
  const merged = { ...stored };
  if (!merged.name || merged.name === merged.symbol) merged.name = cat.name;
  if (!merged.market) merged.market = cat.market;
  if (!merged.industry && cat.industry) merged.industry = cat.industry;

  const catNewer =
    cat.latestTradeDate &&
    (!merged.latestTradeDate || String(cat.latestTradeDate) >= String(merged.latestTradeDate));
  if (cat.closePrice !== null && (catNewer || merged.closePrice === null || merged.closePrice === undefined)) {
    merged.closePrice = cat.closePrice;
    merged.spread = cat.spread;
    if (cat.latestTradeDate) merged.latestTradeDate = cat.latestTradeDate;
  }
  if (cat.peRatio !== null && (catNewer || merged.peRatio === null || merged.peRatio === undefined)) {
    merged.peRatio = cat.peRatio;
  }
  if (cat.pbRatio !== null && (catNewer || merged.pbRatio === null || merged.pbRatio === undefined)) {
    merged.pbRatio = cat.pbRatio;
  }
  if (cat.dividendYieldPct !== null && (catNewer || merged.dividendYieldPct === null || merged.dividendYieldPct === undefined)) {
    merged.dividendYieldPct = cat.dividendYieldPct;
  }
  if (!merged.fundamentalsLive) {
    if (cat.revenueYoyPct !== null && cat.revenueYoyPct !== undefined) merged.revenueYoyPct = cat.revenueYoyPct;
    if (cat.revenueMomPct !== null && cat.revenueMomPct !== undefined) merged.revenueMomPct = cat.revenueMomPct;
    if (cat.grossMarginPct !== null && cat.grossMarginPct !== undefined) merged.grossMarginPct = cat.grossMarginPct;
    if (cat.operatingMarginPct !== null && cat.operatingMarginPct !== undefined) merged.operatingMarginPct = cat.operatingMarginPct;
    if (cat.netMarginPct !== null && cat.netMarginPct !== undefined) merged.netMarginPct = cat.netMarginPct;
    if (cat.ttmEps !== null && cat.ttmEps !== undefined) merged.ttmEps = cat.ttmEps;
    if (cat.roePct !== null && cat.roePct !== undefined) merged.roePct = cat.roePct;
    if (cat.debtRatioPct !== null && cat.debtRatioPct !== undefined) merged.debtRatioPct = cat.debtRatioPct;
    if (cat.currentRatioPct !== null && cat.currentRatioPct !== undefined) merged.currentRatioPct = cat.currentRatioPct;
    if (!merged.dupont?.quarterly?.length && cat.dupont?.quarterly?.length) {
      merged.dupont = cat.dupont;
    }
  } else if (
    (merged.currentRatioPct === null || merged.currentRatioPct === undefined) &&
    !merged.liquidityRatios?.length &&
    cat.currentRatioPct !== null &&
    cat.currentRatioPct !== undefined
  ) {
    merged.currentRatioPct = cat.currentRatioPct;
  }
  if (!Array.isArray(merged.roicSeries) && cat.roicPct !== null && cat.roicPct !== undefined) {
    merged.roicPct = cat.roicPct;
    merged.roicIsApprox = Boolean(cat.roicIsApprox);
  }
  return merged;
}

function buildStockSummary(stock) {
  const qList = Array.isArray(stock?.dupont?.quarterly) ? stock.dupont.quarterly : [];
  const yList = Array.isArray(stock?.dupont?.yearly) ? stock.dupont.yearly : [];
  const last4Q = qList.slice(-4);
  const lastY = yList.length ? yList[yList.length - 1] : null;
  const liqList = Array.isArray(stock?.liquidityRatios) ? stock.liquidityRatios : [];
  const lastLiq = liqList.length ? liqList[liqList.length - 1] : null;
  const cfList = Array.isArray(stock?.cashFlowSeries) ? stock.cashFlowSeries : [];
  const lastCf = cfList.length ? cfList[cfList.length - 1] : null;
  const strat = stock?.expectedPriceRange || null;
  return {
    symbol: stock.symbol,
    name: stock.name,
    market: stock.market,
    industry: stock.industry || "",
    latestTradeDate: stock.latestTradeDate || null,
    closePrice: stock.closePrice ?? null,
    spread: stock.spread ?? null,
    peRatio: stock.peRatio ?? null,
    pbRatio: stock.pbRatio ?? null,
    dividendYieldPct: stock.dividendYieldPct ?? null,
    high52w: stock.high52w ?? null,
    low52w: stock.low52w ?? null,
    return1mPct: stock.return1mPct ?? null,
    return3mPct: stock.return3mPct ?? null,
    revenueYoyPct: stock.revenueYoyPct ?? null,
    revenueMomPct: stock.revenueMomPct ?? null,
    grossMarginPct: stock.grossMarginPct ?? null,
    operatingMarginPct: stock.operatingMarginPct ?? null,
    netMarginPct: stock.netMarginPct ?? null,
    roePct: stock.roePct ?? null,
    roicPct: stock.roicPct ?? null,
    roicIsApprox: Boolean(stock.roicIsApprox),
    debtRatioPct: stock.debtRatioPct ?? null,
    currentRatioPct: stock.currentRatioPct ?? lastLiq?.currentRatioPct ?? null,
    quickRatioPct: stock.quickRatioPct ?? lastLiq?.quickRatioPct ?? null,
    freeCashFlowBn: stock.freeCashFlowBn ?? lastCf?.freeCashFlowBn ?? null,
    expRoeHighPct: stock.expRoeHighPct ?? strat?.avgHighExpectedRoePct ?? null,
    expRoeLowPct: stock.expRoeLowPct ?? strat?.avgLowExpectedRoePct ?? null,
    ttmEps: stock.ttmEps ?? null,
    latestCashDividend: stock.latestCashDividend ?? null,
    dividendStreakYears: stock.dividendStreakYears ?? null,
    dupont: {
      quarterly: last4Q,
      yearly: lastY ? [lastY] : [],
    },
    source: stock.source || "baseline",
    fundamentalsLive: Boolean(stock.fundamentalsLive),
    dailyPricesLive: Boolean(stock.dailyPricesLive),
    updatedAt: stock.updatedAt || null,
    _summary: true,
  };
}

// ── Auth Middleware for Privileged Sync & Private Cloud Run Routes ──────────

const AUTH_ALLOWED_EMAILS = new Set(
  String(process.env.AUTH_ALLOWED_EMAIL || process.env.AUTH_ALLOWED_EMAILS || "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean)
);
const REQUIRE_APP_AUTH = IS_CLOUD_RUN && !USE_SQLITE && AUTH_ALLOWED_EMAILS.size > 0;

async function requireVerifiedUser(req, res, next) {
  if (USE_SQLITE && !IS_CLOUD_RUN) {
    req.user = { uid: "local", email: "local@sqlite" };
    return next();
  }
  const header = req.headers.authorization || "";
  if (!header.startsWith("Bearer ")) {
    return res.status(401).json({ error: "Authentication required. Please sign in with Google." });
  }
  const idToken = header.slice("Bearer ".length).trim();
  try {
    const decoded = await adminAuth.verifyIdToken(idToken);
    if (AUTH_ALLOWED_EMAILS.size > 0) {
      const email = String(decoded?.email || "").trim().toLowerCase();
      if (!decoded?.email_verified || !AUTH_ALLOWED_EMAILS.has(email)) {
        return res.status(403).json({ error: "Access denied. This account is not authorized." });
      }
    }
    req.user = decoded;
    return next();
  } catch (err) {
    return res.status(401).json({ error: "Invalid or expired sign-in token." });
  }
}

// ── Seed-Once & Daily-Price Backfill Helpers ────────────────────────────────

async function fetchLiveDailyBars(symbol, startDaily) {
  const raw = await fetchFinMindDataset("TaiwanStockPrice", symbol, startDaily);
  return raw
    .map((r) => ({
      tradeDate: String(r.date || "").slice(0, 10),
      open: parseNum(r.open) ?? 0,
      high: parseNum(r.max) ?? 0,
      low: parseNum(r.min) ?? 0,
      close: parseNum(r.close) ?? 0,
      volume: parseNum(r.Trading_Volume) ?? 0,
      spread: Number((parseNum(r.spread) ?? 0).toFixed(2)),
    }))
    .filter((b) => b.tradeDate && b.close > 0)
    .sort((a, b) => a.tradeDate.localeCompare(b.tradeDate))
    .slice(-250)
    .map((b) => ({
      ...b,
      open: b.open > 0 ? b.open : b.close,
      high: b.high > 0 ? b.high : b.close,
      low: b.low > 0 ? b.low : b.close,
    }));
}

async function backfillDailyPricesFromFinMind(stocks) {
  const markAlreadyLive = [];
  const needFetch = [];
  for (const s of stocks) {
    if (s.dailyPricesLive || s.source === "python-sqlite") continue;
    if (Array.isArray(s.dailyPrices) && s.dailyPrices.length >= 200) {
      markAlreadyLive.push({ symbol: s.symbol, patch: { dailyPricesLive: true } });
    } else {
      needFetch.push(s);
    }
  }
  if (markAlreadyLive.length) {
    await stockStore.mergeStocksBatch(markAlreadyLive);
  }
  if (!needFetch.length) return 0;

  const startDaily = new Date(Date.now() - 400 * 86400000).toISOString().slice(0, 10);
  const nowIso = new Date().toISOString();
  let updated = 0;

  for (let i = 0; i < needFetch.length; i += 6) {
    const chunk = needFetch.slice(i, i + 6);
    const settled = await Promise.allSettled(
      chunk.map(async (s) => {
        const bars = await fetchLiveDailyBars(s.symbol, startDaily);
        if (!bars.length) return null;
        const lastBar = bars[bars.length - 1];
        const prev1m = bars[Math.max(0, bars.length - 22)];
        const prev3m = bars[Math.max(0, bars.length - 64)];
        return {
          symbol: s.symbol,
          patch: {
            dailyPrices: bars,
            dailyPricesLive: true,
            latestTradeDate: lastBar.tradeDate,
            closePrice: lastBar.close,
            spread: lastBar.spread,
            high52w: Math.max(...bars.map((b) => b.high)),
            low52w: Math.min(...bars.map((b) => b.low)),
            return1mPct: pctChange(lastBar.close, prev1m?.close ?? null),
            return3mPct: pctChange(lastBar.close, prev3m?.close ?? null),
            updatedAt: nowIso,
          },
        };
      }),
    );
    const batchUpdates = settled
      .filter((r) => r.status === "fulfilled" && r.value)
      .map((r) => r.value);
    if (batchUpdates.length) {
      await stockStore.mergeStocksBatch(batchUpdates);
      updated += batchUpdates.length;
    }
  }
  return updated;
}

let seedPromise = null;
async function ensureStocksSeeded() {
  if (!seedPromise) {
    seedPromise = (async () => {
      const existing = await stockStore.getAllStocks();
      if (existing.length) {
        const seedBySym = new Map(getSeedStocks().map((s) => [s.symbol, s]));
        const missingCapDocs = existing.filter((d) => !d.capitalStructure?.length);
        const liveCapBySym = new Map();
        if (missingCapDocs.length) {
          await Promise.allSettled(
            missingCapDocs.map(async (d) => {
              const sym = d.symbol;
              const rows = await fetchCapitalStructure(sym);
              if (rows.length) liveCapBySym.set(sym, rows);
            }),
          );
        }

        const toBackfill = [];
        for (const data of existing) {
          const patch = {};
          if (!data.dupont || (!data.dupont.quarterly?.length && !data.dupont.yearly?.length)) {
            patch.dupont = buildDupontFromMetrics(data.netMarginPct, data.roePct, data.debtRatioPct);
          }
          const needsExtended =
            !data.financialStructure?.length ||
            !data.liquidityRatios?.length ||
            !data.nonOpAndLtInv?.length ||
            !data.cashFlowSeries?.length ||
            !data.cccSeries?.length ||
            !data.capitalStructure?.length ||
            !data.evaluationIndex?.length ||
            !data.expectedPriceRange?.yearly?.length;
          if (needsExtended) {
            const ext = buildExtendedAnalyticsFromMetrics(data);
            if (!data.financialStructure?.length) patch.financialStructure = ext.financialStructure;
            if (!data.liquidityRatios?.length) patch.liquidityRatios = ext.liquidityRatios;
            if (!data.nonOpAndLtInv?.length) patch.nonOpAndLtInv = ext.nonOpAndLtInv;
            if (!data.cashFlowSeries?.length) patch.cashFlowSeries = ext.cashFlowSeries;
            if (!data.cccSeries?.length) patch.cccSeries = ext.cccSeries;
            if (!data.capitalStructure?.length) {
              patch.capitalStructure = liveCapBySym.get(data.symbol) || ext.capitalStructure;
            }
            if (!data.evaluationIndex?.length) patch.evaluationIndex = ext.evaluationIndex;
            if (!data.expectedPriceRange?.yearly?.length) patch.expectedPriceRange = ext.expectedPriceRange;
          }
          const rev = Array.isArray(data.monthlyRevenue) ? data.monthlyRevenue : [];
          const hasMaAndAcc = rev.length >= 12 && rev.some((r) => r.ma12Bn !== null && r.ma12Bn !== undefined) && rev.some((r) => r.accYoyPct !== null && r.accYoyPct !== undefined);
          if (!hasMaAndAcc) {
            const enriched = enrichMonthlyRevenue(rev);
            const enrichedHasAll = enriched.some((r) => r.ma12Bn !== null && r.ma12Bn !== undefined) && enriched.some((r) => r.accYoyPct !== null && r.accYoyPct !== undefined);
            if (enrichedHasAll) {
              patch.monthlyRevenue = enriched;
            } else if (seedBySym.has(data.symbol)) {
              patch.monthlyRevenue = seedBySym.get(data.symbol).monthlyRevenue;
            } else if (enriched.length) {
              patch.monthlyRevenue = enriched;
            }
          }
          if (Object.keys(patch).length) {
            toBackfill.push({ symbol: data.symbol, patch });
          }
        }
        if (toBackfill.length) {
          await stockStore.mergeStocksBatch(toBackfill);
        }

        const existingSyms = new Set(existing.map((s) => s.symbol));
        const missingSeeds = getSeedStocks().filter((s) => !existingSyms.has(s.symbol));
        if (missingSeeds.length) {
          await stockStore.setStocksBatch(missingSeeds);
          try {
            await refreshTrackedFromOpenApi(missingSeeds);
          } catch (_err) {
            // Baseline universe entries are already persisted
          }
        }

        stockStore.getAllStocks()
          .then((allStocks) => backfillDailyPricesFromFinMind(allStocks))
          .then((count) => { if (count > 0) invalidateStocksPayloadCache(); })
          .catch(() => {
            // Non-fatal: baseline daily series remains available
          });
        return;
      }

      const seeds = getSeedStocks();
      await stockStore.setStocksBatch(seeds);
      // Best-effort live price/valuation overlay from TWSE/TPEx OpenAPI + 250-day FinMind daily history
      try {
        await refreshTrackedFromOpenApi(seeds);
      } catch (_err) {
        // Baseline seed is already persisted
      }
      try {
        const freshStocks = await stockStore.getAllStocks();
        await backfillDailyPricesFromFinMind(freshStocks);
      } catch (_err) {
        // Non-fatal: baseline daily series remains available
      }
      if (USE_SQLITE && process.env.AUTO_IMPORT_PYTHON_DB === "1" && fs.existsSync(PYTHON_SQLITE_PATH)) {
        try {
          await importFromPythonSqlite({ pythonDbPath: PYTHON_SQLITE_PATH, stockStore });
        } catch (err) {
          console.warn("AUTO_IMPORT_PYTHON_DB failed:", err?.message || err);
        }
      }
    })().catch((err) => {
      seedPromise = null;
      throw err;
    });
  }
  return seedPromise;
}

// ── API Endpoints ───────────────────────────────────────────────────────────

app.get("/api/health", (_req, res) => {
  res.json({ ok: true, storageMode: USE_SQLITE ? "sqlite" : "firestore" });
});

app.get("/api/config", (_req, res) => {
  res.json({
    storageMode: USE_SQLITE ? "sqlite" : "firestore",
    firebaseConfig: USE_SQLITE ? null : firebaseConfig,
    pythonDbAvailable: USE_SQLITE ? fs.existsSync(PYTHON_SQLITE_PATH) : false,
    requireAuth: REQUIRE_APP_AUTH,
  });
});

app.use("/api", (req, res, next) => {
  if (!REQUIRE_APP_AUTH) return next();
  if (req.path === "/health" || req.path === "/config") return next();
  // Browser <a> link clicks cannot attach Authorization headers; this route only 302-redirects to public TWSE PDFs.
  if (req.method === "GET" && /^\/stocks\/[A-Za-z0-9]{4,10}\/reports\/pdf$/.test(req.path)) return next();
  return requireVerifiedUser(req, res, next);
});

app.get("/api/stocks", async (req, res) => {
  try {
    await ensureStocksSeeded();

    // Non-blocking catalog refresh: return stored stocks immediately on cold start
    // while warming the whole-market OpenAPI catalog in the background.
    const catalog = marketCatalogCache.map;
    const effectiveTtl = catalog.size >= 1500 ? CATALOG_TTL_MS : 2 * 60 * 1000;
    const catalogStale = catalog.size === 0 || Date.now() - marketCatalogCache.fetchedAt >= effectiveTtl;
    if (catalogStale) {
      getWholeMarketCatalog().catch(() => {});
    }

    if (stocksPayloadCache.version !== stocksCacheVersion || !stocksPayloadCache.raw) {
      const stored = await stockStore.getAllStocks();
      const mergedBySym = new Map();

      for (const [sym, cat] of catalog.entries()) {
        mergedBySym.set(sym, cat);
      }
      for (const s of stored) {
        if (!COMMON_STOCK_SYMBOL_RE.test(String(s?.symbol || "").trim())) continue;
        mergedBySym.set(s.symbol, mergeStoredWithCatalog(s, catalog.get(s.symbol)));
      }

      const stocks = [...mergedBySym.values()]
        .sort((a, b) => String(a.symbol).localeCompare(String(b.symbol)))
        .map(buildStockSummary);

      const raw = Buffer.from(JSON.stringify({ stocks, totalCount: stocks.length }));
      const gz = zlib.gzipSync(raw, { level: 6 });
      stocksPayloadCache = { raw, gz, version: stocksCacheVersion };
    }

    const acceptGzip = /\bgzip\b/i.test(String(req.headers["accept-encoding"] || ""));
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    res.setHeader("Vary", "Accept-Encoding");
    res.setHeader("Cache-Control", "public, max-age=15, stale-while-revalidate=60");
    if (acceptGzip && stocksPayloadCache.gz) {
      res.setHeader("Content-Encoding", "gzip");
      res.setHeader("Content-Length", String(stocksPayloadCache.gz.length));
      return res.end(stocksPayloadCache.gz);
    }
    res.setHeader("Content-Length", String(stocksPayloadCache.raw.length));
    return res.end(stocksPayloadCache.raw);
  } catch (err) {
    console.error("GET /api/stocks failed:", err);
    res.status(500).json({ error: "Failed to load stocks." });
  }
});

app.get("/api/stocks/:symbol", async (req, res) => {
  try {
    await ensureStocksSeeded();
    const cleanSymbol = String(req.params.symbol || "").trim().toUpperCase();
    if (!/^[A-Za-z0-9]{4,10}$/.test(cleanSymbol)) {
      return res.status(400).json({ error: "Invalid stock symbol." });
    }
    const [stored, catalog] = await Promise.all([
      stockStore.getStock(cleanSymbol),
      getWholeMarketCatalog(),
    ]);
    const cat = catalog.get(cleanSymbol);
    if (!stored && !cat) {
      return res.status(404).json({ error: "Stock not found." });
    }
    const stock = mergeStoredWithCatalog(stored, cat);
    return res.json({ stock });
  } catch (err) {
    console.error("GET /api/stocks/:symbol failed:", err);
    return res.status(500).json({ error: "Failed to load stock details." });
  }
});

// ── TWSE MOPS Financial Report PDF Links (doc.twse.com.tw t57sb01) ───────────

const TWSE_REPORTS_TTL_MS = 60 * 60 * 1000;
const twseReportsCache = new Map();
const big5Decoder = new TextDecoder("big5");

function parseTwseReportRows(html, symbol, year) {
  const reports = [];
  const rowMatches = html.match(/<tr[\s\S]*?<\/tr>/gi) || [];
  for (const rowHtml of rowMatches) {
    const fileMatch = rowHtml.match(/readfile2\("([A-Z])"\s*,\s*"([^"]+)"\s*,\s*"([^"]+\.pdf)"\)/i);
    if (!fileMatch) continue;
    const [, kind, , filename] = fileMatch;
    if (!/^[A-Za-z0-9_.-]+\.pdf$/i.test(filename)) continue;

    const cells = [];
    const tdRegex = /<td[^>]*>([\s\S]*?)<\/td>/gi;
    let m;
    while ((m = tdRegex.exec(rowHtml)) !== null) {
      cells.push(m[1].replace(/<[^>]+>/g, "").replace(/&nbsp;/gi, " ").trim());
    }

    const rawPeriod = cells[1] || "";
    const rawDetail = cells[5] || "";
    const rawSize = (cells[8] || "").replace(/,/g, "");
    const uploadedAt = cells[9] || "";

    let quarter = 0;
    let periodLabel = rawPeriod;
    if (/第一季/.test(rawPeriod)) {
      quarter = 1;
      periodLabel = `${year} Q1`;
    } else if (/第二季/.test(rawPeriod)) {
      quarter = 2;
      periodLabel = `${year} Q2`;
    } else if (/第三季/.test(rawPeriod)) {
      quarter = 3;
      periodLabel = `${year} Q3`;
    } else if (/第四季/.test(rawPeriod)) {
      quarter = 4;
      periodLabel = `${year} Q4`;
    } else if (/年度/.test(rawPeriod)) {
      quarter = 5;
      periodLabel = `${year} Annual`;
    }

    let detail = rawDetail;
    const codeMatch = filename.match(/_([A-Z0-9]+)\.pdf$/i);
    const code = codeMatch ? codeMatch[1].toUpperCase() : "";
    if (code === "AI1") detail = "IFRS Consolidated";
    else if (code === "AIA") detail = "IFRS Consolidated (EN)";
    else if (code === "AI3") detail = "IFRS Individual";
    else if (code === "AIC") detail = "IFRS Individual (EN)";
    else if (code === "AI2") detail = "IFRS Parent-Only";
    else if (code === "AIB") detail = "IFRS Parent-Only (EN)";
    else if (/合併財報/.test(rawDetail)) detail = /英文/.test(rawDetail) ? "IFRS Consolidated (EN)" : "IFRS Consolidated";
    else if (/個體財報/.test(rawDetail)) detail = /英文/.test(rawDetail) ? "IFRS Individual (EN)" : "IFRS Individual";
    else if (/個別財報/.test(rawDetail)) detail = /英文/.test(rawDetail) ? "IFRS Standalone (EN)" : "IFRS Standalone";
    else if (!detail) detail = "Financial Report";

    const isEnglish = /\(EN\)|英文/i.test(detail) || /^AI[ABC]$/i.test(code);
    const isIndividual = /^AI[23BC]$/i.test(code) || /個體|個別|Individual|Parent-Only|Standalone/i.test(detail);
    if (isEnglish || isIndividual) continue;

    const sizeBytes = Number.parseInt(rawSize, 10);

    reports.push({
      filename,
      kind,
      code,
      quarter,
      periodLabel,
      detail,
      isEnglish,
      sizeBytes: Number.isFinite(sizeBytes) ? sizeBytes : null,
      uploadedAt,
      downloadUrl: `/api/stocks/${encodeURIComponent(symbol)}/reports/pdf?filename=${encodeURIComponent(filename)}`,
    });
  }

  // Sort newest quarter first
  reports.sort((a, b) => {
    if (b.quarter !== a.quarter) return b.quarter - a.quarter;
    return String(a.filename).localeCompare(String(b.filename));
  });
  return reports;
}

async function fetchTwseReportsForYear(cleanSymbol, year) {
  const rocYear = year - 1911;
  const cacheKey = `${cleanSymbol}:${year}`;
  const cached = twseReportsCache.get(cacheKey);
  if (cached && Date.now() - cached.fetchedAt < TWSE_REPORTS_TTL_MS) {
    return cached.reports;
  }

  const url = `https://doc.twse.com.tw/server-java/t57sb01?step=1&colorchg=1&co_id=${encodeURIComponent(cleanSymbol)}&year=${rocYear}&mtype=A`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 12000);
  let html = "";
  try {
    const resp = await fetch(url, {
      signal: controller.signal,
      headers: { "User-Agent": "Mozilla/5.0" },
    });
    if (!resp.ok) throw new Error(`HTTP ${resp.status} from doc.twse.com.tw`);
    const buf = new Uint8Array(await resp.arrayBuffer());
    html = big5Decoder.decode(buf);
  } finally {
    clearTimeout(timer);
  }

  const reports = parseTwseReportRows(html, cleanSymbol, year).map((r) => ({ ...r, year }));
  twseReportsCache.set(cacheKey, { reports, fetchedAt: Date.now() });
  return reports;
}

app.get("/api/stocks/:symbol/reports", async (req, res) => {
  try {
    const cleanSymbol = String(req.params.symbol || "").trim().toUpperCase();
    if (!/^[A-Za-z0-9]{4,10}$/.test(cleanSymbol)) {
      return res.status(400).json({ error: "Invalid stock symbol." });
    }
    const currentYear = new Date().getUTCFullYear();

    if (req.query.years !== undefined) {
      const rawYears = Number.parseInt(String(req.query.years), 10);
      const numYears = Number.isFinite(rawYears) ? Math.max(1, Math.min(10, rawYears)) : 5;
      const yearList = [];
      for (let i = 0; i < numYears; i += 1) {
        const y = currentYear - i;
        if (y >= 2013) yearList.push(y);
      }
      const settled = await Promise.allSettled(
        yearList.map((y) => fetchTwseReportsForYear(cleanSymbol, y)),
      );
      const allReports = [];
      for (const r of settled) {
        if (r.status === "fulfilled" && Array.isArray(r.value)) {
          allReports.push(...r.value);
        }
      }
      allReports.sort((a, b) => {
        if (b.year !== a.year) return b.year - a.year;
        if (b.quarter !== a.quarter) return b.quarter - a.quarter;
        return String(a.filename).localeCompare(String(b.filename));
      });
      return res.json({ symbol: cleanSymbol, years: yearList, reports: allReports });
    }

    const rawYear = Number.parseInt(String(req.query.year || currentYear), 10);
    const year = Number.isFinite(rawYear) && rawYear >= 2013 && rawYear <= currentYear ? rawYear : currentYear;
    const rocYear = year - 1911;
    const reports = await fetchTwseReportsForYear(cleanSymbol, year);
    return res.json({ symbol: cleanSymbol, year, rocYear, reports });
  } catch (err) {
    console.error("GET /api/stocks/:symbol/reports failed:", err);
    return res.status(502).json({ error: "Failed to fetch financial report list from TWSE." });
  }
});

app.get("/api/stocks/:symbol/reports/pdf", async (req, res) => {
  try {
    const cleanSymbol = String(req.params.symbol || "").trim().toUpperCase();
    const filename = String(req.query.filename || "").trim();
    if (!/^[A-Za-z0-9]{4,10}$/.test(cleanSymbol)) {
      return res.status(400).send("Invalid stock symbol.");
    }
    if (!/^[A-Za-z0-9_.-]+\.pdf$/i.test(filename)) {
      return res.status(400).send("Invalid report filename.");
    }

    const body = new URLSearchParams({
      step: "9",
      colorchg: "1",
      kind: "A",
      co_id: cleanSymbol,
      filename,
    });
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 12000);
    let html = "";
    try {
      const resp = await fetch("https://doc.twse.com.tw/server-java/t57sb01", {
        method: "POST",
        signal: controller.signal,
        headers: {
          "User-Agent": "Mozilla/5.0",
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body,
      });
      if (!resp.ok) throw new Error(`HTTP ${resp.status} from doc.twse.com.tw`);
      const buf = new Uint8Array(await resp.arrayBuffer());
      html = big5Decoder.decode(buf);
    } finally {
      clearTimeout(timer);
    }

    const match = html.match(/href=['"](\/pdf\/[A-Za-z0-9_.-]+\.pdf)['"]/i);
    if (!match) {
      return res.status(404).send("PDF link not available on TWSE for this file.");
    }
    return res.redirect(302, `https://doc.twse.com.tw${match[1]}`);
  } catch (err) {
    console.error("GET /api/stocks/:symbol/reports/pdf failed:", err);
    return res.status(502).send("Failed to resolve PDF link from TWSE.");
  }
});

// Idempotent, rate-limited on-demand live fundamentals hydration for tracked universe stocks
const hydrateInFlight = new Map();
const hydrateTimestamps = [];
const MAX_HYDRATES_PER_HOUR = 45;
const AUTO_HYDRATE_STALE_MS = 24 * 60 * 60 * 1000;

function needsAutoHydrate(stock) {
  if (!stock) return false;
  if (!stock.fundamentalsLive) return true;
  // Use Array.isArray rather than length so banks/insurers (roicSeries: []) don't re-sync every click.
  if (!Array.isArray(stock.roicSeries)) return true;
  const updatedMs = stock.updatedAt ? Date.parse(stock.updatedAt) : NaN;
  if (!Number.isFinite(updatedMs) || Date.now() - updatedMs > AUTO_HYDRATE_STALE_MS) return true;
  return false;
}

app.post("/api/stocks/:symbol/hydrate", async (req, res) => {
  try {
    await ensureStocksSeeded();
    const cleanSymbol = String(req.params.symbol || "").trim().toUpperCase();
    if (!/^[A-Za-z0-9]{4,10}$/.test(cleanSymbol)) {
      return res.status(400).json({ error: "Invalid stock symbol." });
    }
    const [stored, catalog] = await Promise.all([
      stockStore.getStock(cleanSymbol),
      getWholeMarketCatalog(),
    ]);
    const existing = mergeStoredWithCatalog(stored, catalog.get(cleanSymbol));
    if (!existing) {
      return res.status(404).json({ error: "Symbol is not in the tracked universe." });
    }
    if (!needsAutoHydrate(existing)) {
      return res.json({ stock: existing, hydrated: false });
    }

    if (hydrateInFlight.has(cleanSymbol)) {
      const stock = await hydrateInFlight.get(cleanSymbol);
      return res.json({ stock, hydrated: true });
    }

    const cutoff = Date.now() - 3600 * 1000;
    while (hydrateTimestamps.length && hydrateTimestamps[0] < cutoff) {
      hydrateTimestamps.shift();
    }
    if (hydrateTimestamps.length >= MAX_HYDRATES_PER_HOUR) {
      return res.status(429).json({ error: "Hourly auto-hydration limit reached. Try again later or use Sync.", stock: existing, hydrated: false });
    }
    hydrateTimestamps.push(Date.now());

    const job = (async () => {
      const synced = await syncSingleSymbolFromLive(cleanSymbol, existing);
      await stockStore.setStock(synced);
      return synced;
    })();
    hydrateInFlight.set(cleanSymbol, job);
    try {
      const synced = await job;
      return res.json({ stock: synced, hydrated: true });
    } finally {
      hydrateInFlight.delete(cleanSymbol);
    }
  } catch (err) {
    console.error("POST /api/stocks/:symbol/hydrate failed:", err);
    return res.status(502).json({ error: err instanceof Error ? err.message : "Auto-hydration failed." });
  }
});

app.post("/api/sync", requireVerifiedUser, async (req, res) => {
  try {
    await ensureStocksSeeded();
    const { symbol, symbols, mode } = req.body || {};

    if (mode === "market") {
      const [existing, catalog] = await Promise.all([
        stockStore.getAllStocks(),
        getWholeMarketCatalog({ force: true }),
      ]);
      const updatedStored = await refreshTrackedFromOpenApi(existing);
      const updatedCount = Math.max(updatedStored, catalog.size);
      return res.json({ updatedCount, mode: "market" });
    }

    const rawList = Array.isArray(symbols)
      ? symbols
      : String(symbol || "")
          .split(/[\s,;、]+/)
          .filter(Boolean);
    const uniqueSymbols = [...new Set(rawList.map((s) => String(s || "").trim().toUpperCase()).filter(Boolean))];
    if (!uniqueSymbols.length) {
      return res.status(400).json({ error: "Please enter one or more valid Taiwan stock symbols (e.g. 2330, 3034, 6669)." });
    }
    if (uniqueSymbols.length > 10) {
      return res.status(400).json({ error: "Please sync at most 10 symbols per batch to avoid upstream rate limits." });
    }
    const invalid = uniqueSymbols.find((s) => !/^[A-Za-z0-9]{4,10}$/.test(s));
    if (invalid) {
      return res.status(400).json({ error: `Invalid Taiwan stock symbol "${invalid}" (expected 4-10 letters/digits, e.g. 2330 or 6894).` });
    }

    const catalog = await getWholeMarketCatalog();

    if (uniqueSymbols.length === 1) {
      const cleanSymbol = uniqueSymbols[0];
      const existing = mergeStoredWithCatalog(
        await stockStore.getStock(cleanSymbol),
        catalog.get(cleanSymbol),
      );
      const synced = await syncSingleSymbolFromLive(cleanSymbol, existing);
      await stockStore.setStock(synced);
      return res.json({ stock: synced });
    }

    const syncedStocks = [];
    const failed = [];
    for (const sym of uniqueSymbols) {
      try {
        const existing = mergeStoredWithCatalog(
          await stockStore.getStock(sym),
          catalog.get(sym),
        );
        const synced = await syncSingleSymbolFromLive(sym, existing);
        await stockStore.setStock(synced);
        syncedStocks.push(synced);
      } catch (err) {
        failed.push({ symbol: sym, error: err instanceof Error ? err.message : "Sync failed" });
      }
    }
    if (!syncedStocks.length) {
      return res.status(502).json({ error: failed[0]?.error || "Batch live market sync failed.", failed });
    }
    return res.json({ stocks: syncedStocks, failed, syncedCount: syncedStocks.length });
  } catch (err) {
    console.error("POST /api/sync failed:", err);
    res.status(502).json({ error: err instanceof Error ? err.message : "Live market sync failed." });
  }
});

// ── Local SQLite Watchlist & Screener Preset Routes (Local Mode Only) ───────

if (USE_SQLITE && sqliteStore) {
  app.get("/api/local/watchlists", (_req, res) => {
    try {
      res.json({ watchlists: sqliteStore.getWatchlists() });
    } catch (err) {
      console.error("GET /api/local/watchlists failed:", err);
      res.status(500).json({ error: "Failed to load local watchlists." });
    }
  });

  app.put("/api/local/watchlists/:symbol", (req, res) => {
    const cleanSymbol = String(req.params.symbol || "").trim().toUpperCase();
    if (!/^[A-Za-z0-9]{4,10}$/.test(cleanSymbol)) {
      return res.status(400).json({ error: "Invalid stock symbol." });
    }
    const body = req.body || {};
    const now = new Date().toISOString();
    const item = {
      id: `local_${cleanSymbol}`,
      ownerId: "local",
      symbol: cleanSymbol,
      stockName: String(body.stockName || cleanSymbol).slice(0, 80),
      thesis: String(body.thesis || "").slice(0, 500),
      createdAt: typeof body.createdAt === "string" && body.createdAt ? body.createdAt : now,
      updatedAt: now,
    };
    const tp = parseNum(body.targetPrice);
    if (tp !== null && tp > 0) {
      item.targetPrice = tp;
    }
    try {
      sqliteStore.upsertWatchlist(item);
      return res.json({ item });
    } catch (err) {
      console.error("PUT /api/local/watchlists failed:", err);
      return res.status(500).json({ error: "Failed to save local watchlist item." });
    }
  });

  app.delete("/api/local/watchlists/:symbol", (req, res) => {
    const cleanSymbol = String(req.params.symbol || "").trim().toUpperCase();
    if (!/^[A-Za-z0-9]{4,10}$/.test(cleanSymbol)) {
      return res.status(400).json({ error: "Invalid stock symbol." });
    }
    try {
      sqliteStore.deleteWatchlist(cleanSymbol);
      return res.json({ ok: true });
    } catch (err) {
      console.error("DELETE /api/local/watchlists failed:", err);
      return res.status(500).json({ error: "Failed to delete local watchlist item." });
    }
  });

  app.get("/api/local/presets", (_req, res) => {
    try {
      res.json({ presets: sqliteStore.getPresets() });
    } catch (err) {
      console.error("GET /api/local/presets failed:", err);
      res.status(500).json({ error: "Failed to load local presets." });
    }
  });

  app.post("/api/local/presets", (req, res) => {
    const body = req.body || {};
    const name = String(body.name || "").trim().slice(0, 60);
    if (!name) {
      return res.status(400).json({ error: "Preset name is required." });
    }
    const now = new Date().toISOString();
    const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 24) || "preset";
    const id = `local_${slug}_${Date.now().toString(36)}`;
    const market = ["all", "上市", "上櫃", "twse", "tpex"].includes(body.market) ? body.market : "all";
    const preset = {
      id,
      ownerId: "local",
      name,
      market,
      createdAt: now,
      updatedAt: now,
    };
    for (const key of ["maxPe", "maxPb", "minYield", "minRoe", "minRevYoy", "maxDebt"]) {
      const val = parseNum(body[key]);
      if (val !== null) preset[key] = val;
    }
    if (Array.isArray(body.rules) && body.rules.length) {
      const validOps = new Set([">=", "<=", ">", "<", "="]);
      const cleaned = body.rules
        .slice(0, 20)
        .map((r) => ({
          field: String(r?.field || "").slice(0, 32),
          op: validOps.has(r?.op) ? r.op : ">=",
          value: parseNum(r?.value),
        }))
        .filter((r) => r.field && r.value !== null);
      if (cleaned.length) preset.rules = cleaned;
    }
    try {
      sqliteStore.upsertPreset(preset);
      return res.json({ preset });
    } catch (err) {
      console.error("POST /api/local/presets failed:", err);
      return res.status(500).json({ error: "Failed to save local preset." });
    }
  });

  app.delete("/api/local/presets/:id", (req, res) => {
    const id = String(req.params.id || "").trim();
    if (!id || id.length > 100) {
      return res.status(400).json({ error: "Invalid preset ID." });
    }
    try {
      sqliteStore.deletePreset(id);
      return res.json({ ok: true });
    } catch (err) {
      console.error("DELETE /api/local/presets failed:", err);
      return res.status(500).json({ error: "Failed to delete local preset." });
    }
  });

  app.post("/api/local/import-python-db", async (_req, res) => {
    try {
      await ensureStocksSeeded();
      const summary = await importFromPythonSqlite({
        pythonDbPath: PYTHON_SQLITE_PATH,
        stockStore,
      });
      return res.json(summary);
    } catch (err) {
      console.error("POST /api/local/import-python-db failed:", err);
      const status = err?.message?.includes("not found") ? 404 : 500;
      return res.status(status).json({
        error: err instanceof Error ? err.message : "Failed to import from Python SQLite database.",
      });
    }
  });
}

app.get("*", (_req, res) => {
  res.sendFile(path.join(__dirname, "public", "index.html"));
});

const PORT = Number(process.env.PORT) || 8080;
const HOST = process.env.K_SERVICE ? "0.0.0.0" : "127.0.0.1";

app.listen(PORT, HOST, () => {
  const modeLabel = USE_SQLITE ? `SQLite (${sqliteStore.dbPath})` : `Firestore (${firebaseConfig.projectId}/${firebaseConfig.firestoreDatabaseId})`;
  console.log(`StockCat dashboard listening at http://localhost:${PORT} [${modeLabel}]`);
  // Warm caches in the background so the first visitor gets an instant response
  ensureStocksSeeded().catch((err) => console.warn("Startup seed warm failed:", err?.message || err));
  getWholeMarketCatalog().catch((err) => console.warn("Startup catalog warm failed:", err?.message || err));
});
