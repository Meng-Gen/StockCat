import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import { initializeApp as initializeAdminApp, getApps as getAdminApps } from "firebase-admin/app";
import { getAuth as getAdminAuth } from "firebase-admin/auth";
import { getFirestore as getAdminFirestore } from "firebase-admin/firestore";
import { buildDupontFromMetrics, getSeedStocks } from "./src/seedData.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const firebaseConfig = JSON.parse(
  fs.readFileSync(path.join(__dirname, "firebase-applet-config.json"), "utf8"),
);

const adminApp = getAdminApps().length
  ? getAdminApps()[0]
  : initializeAdminApp({ projectId: firebaseConfig.projectId });

const adminAuth = getAdminAuth(adminApp);
const db = getAdminFirestore(adminApp, firebaseConfig.firestoreDatabaseId);

const app = express();
app.use(express.json({ limit: "256kb" }));
app.use(express.static(path.join(__dirname, "public")));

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

async function syncSingleSymbolFromLive(symbol, existingDoc = null) {
  const cleanSymbol = String(symbol || "").trim().toUpperCase();
  if (!/^[A-Za-z0-9]{4,10}$/.test(cleanSymbol)) {
    throw new Error("Invalid Taiwan stock symbol format (expected 4-10 alphanumeric characters).");
  }

  const now = new Date();
  const startPriceDate = new Date(now.getTime() - 400 * 86400000).toISOString().slice(0, 10);
  const startRevDate = new Date(now.getTime() - 560 * 86400000).toISOString().slice(0, 10);
  const startFundDate = `${now.getUTCFullYear() - 5}-01-01`;

  const [priceRes, perRes, revRes, incRes, bsRes, divRes, infoRes] = await Promise.allSettled([
    fetchFinMindDataset("TaiwanStockPrice", cleanSymbol, startPriceDate),
    fetchFinMindDataset("TaiwanStockPER", cleanSymbol, startPriceDate),
    fetchFinMindDataset("TaiwanStockMonthRevenue", cleanSymbol, startRevDate),
    fetchFinMindDataset("TaiwanStockFinancialStatements", cleanSymbol, startFundDate),
    fetchFinMindDataset("TaiwanStockBalanceSheet", cleanSymbol, startFundDate),
    fetchFinMindDataset("TaiwanStockDividend", cleanSymbol, startFundDate),
    fetchFinMindDataset("TaiwanStockInfo", cleanSymbol, "2020-01-01"),
  ]);

  const rawPrices = priceRes.status === "fulfilled" ? priceRes.value : [];
  const rawPer = perRes.status === "fulfilled" ? perRes.value : [];
  const rawRev = revRes.status === "fulfilled" ? revRes.value : [];
  const rawInc = incRes.status === "fulfilled" ? incRes.value : [];
  const rawBs = bsRes.status === "fulfilled" ? bsRes.value : [];
  const rawDiv = divRes.status === "fulfilled" ? divRes.value : [];
  const rawInfo = infoRes.status === "fulfilled" ? infoRes.value : [];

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

  // Weekly OHLCV aggregation
  const dailyNorm = rawPrices.map((r) => ({
    date: String(r.date || "").slice(0, 10),
    open: parseNum(r.open) ?? 0,
    high: parseNum(r.max) ?? 0,
    low: parseNum(r.min) ?? 0,
    close: parseNum(r.close) ?? 0,
    volume: parseNum(r.Trading_Volume) ?? 0,
    spread: parseNum(r.spread) ?? 0,
  }));
  const weeklyAll = aggregateDailyToWeeklyPrices(dailyNorm);
  const weeklyPrices = weeklyAll.slice(-52);
  const latestBar = weeklyPrices[weeklyPrices.length - 1] || null;
  const latestTradeDate = latestBar?.tradeDate || existingDoc?.latestTradeDate || now.toISOString().slice(0, 10);
  const closePrice = latestBar?.close ?? existingDoc?.closePrice ?? null;
  const spread = latestBar?.spread ?? existingDoc?.spread ?? null;
  const high52w = weeklyPrices.length ? Math.max(...weeklyPrices.map((w) => w.high)) : (existingDoc?.high52w ?? null);
  const low52w = weeklyPrices.length ? Math.min(...weeklyPrices.map((w) => w.low)) : (existingDoc?.low52w ?? null);

  let return1mPct = existingDoc?.return1mPct ?? null;
  let return3mPct = existingDoc?.return3mPct ?? null;
  if (latestBar && weeklyPrices.length >= 2) {
    const latestMs = new Date(`${latestBar.tradeDate}T00:00:00Z`).getTime();
    const prior1m = [...weeklyPrices].reverse().find((w) => new Date(`${w.tradeDate}T00:00:00Z`).getTime() <= latestMs - 28 * 86400000);
    const prior3m = [...weeklyPrices].reverse().find((w) => new Date(`${w.tradeDate}T00:00:00Z`).getTime() <= latestMs - 84 * 86400000);
    if (prior1m) return1mPct = pctChange(closePrice, prior1m.close);
    if (prior3m) return3mPct = pctChange(closePrice, prior3m.close);
  }

  // Latest weekly valuation (collapse to latest date in latest week)
  const sortedPer = [...rawPer].filter((r) => r.date).sort((a, b) => String(a.date).localeCompare(String(b.date)));
  const latestPer = sortedPer[sortedPer.length - 1] || null;
  const peRatio = parseNum(latestPer?.PER) ?? existingDoc?.peRatio ?? null;
  const pbRatio = parseNum(latestPer?.PBR) ?? existingDoc?.pbRatio ?? null;
  const dividendYieldPct = parseNum(latestPer?.dividend_yield) ?? existingDoc?.dividendYieldPct ?? null;

  // Monthly revenue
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
  const monthlyRevenue = sortedYms.slice(-12).map((ym) => {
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
    const eps = a.EPS ?? a["基本每股盈餘（元）"] ?? null;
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

  // Balance Sheet for ROE & Debt Ratio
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
  const latestBsDate = [...bsByDate.keys()].sort().pop();
  const latestBs = latestBsDate ? bsByDate.get(latestBsDate) : {};
  const totalAssets = latestBs.TotalAssets ?? latestBs["資產總計"] ?? null;
  const totalLiab = latestBs.TotalLiabilities ?? latestBs["負債總計"] ?? null;
  const totalEquity = latestBs.Equity ?? latestBs["權益總計"] ?? null;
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
    const assets = bs.TotalAssets ?? bs["資產總計"] ?? null;
    const equity = bs.Equity ?? bs["權益總計"] ?? null;
    const pt = makeDupontPoint(dt, rev, ni, assets, equity);
    if (pt) dupontQuarterly.push(pt);
  }

  const bsByYear = new Map();
  for (const dt of [...bsByDate.keys()].sort()) {
    bsByYear.set(dt.slice(0, 4), { dt, bs: bsByDate.get(dt) });
  }
  const dupontYearly = [];
  for (const yr of [...incByYear.keys()].sort()) {
    const qs = incByYear.get(yr);
    const bsEntry = bsByYear.get(yr);
    if (!qs || qs.length < 4 || !bsEntry) continue;
    const yrRev = qs.reduce((s, q) => s + q.rev, 0);
    const yrNi = qs.reduce((s, q) => s + q.ni, 0);
    const assets = bsEntry.bs.TotalAssets ?? bsEntry.bs["資產總計"] ?? null;
    const equity = bsEntry.bs.Equity ?? bsEntry.bs["權益總計"] ?? null;
    const pt = makeDupontPoint(bsEntry.dt, yrRev, yrNi, assets, equity);
    if (pt) dupontYearly.push(pt);
  }

  const dupont = dupontQuarterly.length || dupontYearly.length
    ? { quarterly: dupontQuarterly.slice(-8), yearly: dupontYearly.slice(-6) }
    : (existingDoc?.dupont || buildDupontFromMetrics(latestQ?.netMarginPct ?? existingDoc?.netMarginPct, roePct, debtRatioPct));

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
    debtRatioPct,
    ttmEps,
    latestCashDividend: latestDiv?.cashDividend ?? existingDoc?.latestCashDividend ?? null,
    dividendStreakYears: streak || existingDoc?.dividendStreakYears || 0,
    weeklyPrices: weeklyPrices.length ? weeklyPrices : (existingDoc?.weeklyPrices || []),
    monthlyRevenue: monthlyRevenue.length ? monthlyRevenue : (existingDoc?.monthlyRevenue || []),
    quarterlyFinancials: quarterlyFinancials.length
      ? quarterlyFinancials.map(({ _netIncome, ...rest }) => rest)
      : (existingDoc?.quarterlyFinancials || []),
    dupont,
    annualDividends: annualDividends.length ? annualDividends : (existingDoc?.annualDividends || []),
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

  const batch = db.batch();
  let updatedCount = 0;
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
        const wk = weekStartIso(p.tradeDate);
        const series = Array.isArray(stock.weeklyPrices) ? [...stock.weeklyPrices] : [];
        const existingIdx = series.findIndex((b) => b.weekDate === wk);
        const newBar = {
          weekDate: wk,
          tradeDate: p.tradeDate,
          open: p.open,
          high: p.high,
          low: p.low,
          close: p.close,
          volume: p.volume,
        };
        if (existingIdx >= 0) {
          series[existingIdx] = {
            ...series[existingIdx],
            tradeDate: p.tradeDate,
            high: Math.max(series[existingIdx].high || p.high, p.high),
            low: Math.min(series[existingIdx].low || p.low, p.low),
            close: p.close,
          };
        } else {
          series.push(newBar);
        }
        updated.weeklyPrices = series.slice(-52);
        updated.high52w = Math.max(...updated.weeklyPrices.map((b) => b.high));
        updated.low52w = Math.min(...updated.weeklyPrices.map((b) => b.low));
      }
    }
    if (v) {
      if (v.peRatio !== null) updated.peRatio = v.peRatio;
      if (v.pbRatio !== null) updated.pbRatio = v.pbRatio;
      if (v.dividendYieldPct !== null) updated.dividendYieldPct = v.dividendYieldPct;
    }
    batch.set(db.collection("stocks").doc(stock.symbol), updated, { merge: true });
    updatedCount += 1;
  }

  if (updatedCount > 0) {
    await batch.commit();
  }
  return updatedCount;
}

// ── Auth Middleware for Privileged Sync Routes ──────────────────────────────

async function requireVerifiedUser(req, res, next) {
  const header = req.headers.authorization || "";
  if (!header.startsWith("Bearer ")) {
    return res.status(401).json({ error: "Authentication required. Please sign in with Google." });
  }
  const idToken = header.slice("Bearer ".length).trim();
  try {
    req.user = await adminAuth.verifyIdToken(idToken);
    return next();
  } catch (err) {
    return res.status(401).json({ error: "Invalid or expired sign-in token." });
  }
}

// ── Seed-Once Helper ────────────────────────────────────────────────────────

let seedPromise = null;
async function ensureStocksSeeded() {
  if (!seedPromise) {
    seedPromise = (async () => {
      const snap = await db.collection("stocks").get();
      if (!snap.empty) {
        const missingDupont = snap.docs.filter((d) => {
          const data = d.data();
          return !data.dupont || (!data.dupont.quarterly?.length && !data.dupont.yearly?.length);
        });
        if (missingDupont.length) {
          const batch = db.batch();
          for (const docSnap of missingDupont) {
            const data = docSnap.data();
            batch.set(
              docSnap.ref,
              { dupont: buildDupontFromMetrics(data.netMarginPct, data.roePct, data.debtRatioPct) },
              { merge: true },
            );
          }
          await batch.commit();
        }
        return;
      }
      const seeds = getSeedStocks();
      const batch = db.batch();
      for (const stock of seeds) {
        batch.set(db.collection("stocks").doc(stock.symbol), stock);
      }
      await batch.commit();
      // Best-effort live price/valuation overlay from TWSE/TPEx OpenAPI
      try {
        await refreshTrackedFromOpenApi(seeds);
      } catch (_err) {
        // Baseline seed is already persisted in Firestore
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
  res.json({ ok: true });
});

app.get("/api/stocks", async (_req, res) => {
  try {
    await ensureStocksSeeded();
    const snap = await db.collection("stocks").get();
    const stocks = snap.docs
      .map((d) => d.data())
      .sort((a, b) => String(a.symbol).localeCompare(String(b.symbol)));
    res.json({ stocks });
  } catch (err) {
    console.error("GET /api/stocks failed:", err);
    res.status(500).json({ error: "Failed to load stocks." });
  }
});

app.post("/api/sync", requireVerifiedUser, async (req, res) => {
  try {
    await ensureStocksSeeded();
    const { symbol, mode } = req.body || {};

    if (mode === "market") {
      const snap = await db.collection("stocks").get();
      const existing = snap.docs.map((d) => d.data());
      const updatedCount = await refreshTrackedFromOpenApi(existing);
      return res.json({ updatedCount, mode: "market" });
    }

    const cleanSymbol = String(symbol || "").trim().toUpperCase();
    if (!/^[A-Za-z0-9]{4,10}$/.test(cleanSymbol)) {
      return res.status(400).json({ error: "Please enter a valid Taiwan stock symbol (e.g. 2330 or 6894)." });
    }

    const docRef = db.collection("stocks").doc(cleanSymbol);
    const existingSnap = await docRef.get();
    const synced = await syncSingleSymbolFromLive(cleanSymbol, existingSnap.exists ? existingSnap.data() : null);
    await docRef.set(synced);
    return res.json({ stock: synced });
  } catch (err) {
    console.error("POST /api/sync failed:", err);
    res.status(502).json({ error: err instanceof Error ? err.message : "Live market sync failed." });
  }
});

app.get("*", (_req, res) => {
  res.sendFile(path.join(__dirname, "public", "index.html"));
});

const PORT = Number(process.env.PORT) || 8080;
const HOST = process.env.K_SERVICE ? "0.0.0.0" : "127.0.0.1";

app.listen(PORT, HOST, () => {
  console.log(`StockCat dashboard listening at http://localhost:${PORT}`);
});
