import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  buildDailySeries,
  buildDupontFromMetrics,
  buildExtendedAnalyticsFromMetrics,
  enrichMonthlyRevenue,
} from "./seedData.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const DEFAULT_PYTHON_SQLITE_PATH = path.resolve(
  __dirname,
  "..",
  "..",
  "stockcat",
  "data",
  "stockcat.db",
);

// Account aliases covering FinMind v4 (origin_name & type), TWSE/TPEx OpenAPI, and legacy MOPS
const IS_ALIASES = {
  revenue: ["營業收入合計", "營業收入", "營業收入淨額", "淨收益", "收益", "Revenue"],
  cost: ["營業成本合計", "營業成本", "CostOfGoodsSold"],
  grossProfit: ["營業毛利（毛損）淨額", "營業毛利（毛損）", "營業毛利(毛損)淨額", "營業毛利", "GrossProfit"],
  sga: ["營業費用合計", "營業費用", "OperatingExpenses"],
  operatingIncome: ["營業利益（損失）", "營業利益(損失)", "營業利益", "OperatingIncome"],
  nonOp: ["營業外收入及支出合計", "營業外收入及支出", "TotalNonoperatingIncomeAndExpense"],
  netIncome: [
    "本期淨利（淨損）",
    "本期淨利(淨損)",
    "歸屬於母公司業主之淨利（損）",
    "歸屬於母公司業主之淨利(損)",
    "稅後淨利",
    "IncomeAfterTaxes",
  ],
  eps: ["基本每股盈餘（元）", "基本每股盈餘(元)", "基本每股盈餘", "EPS"],
};

const BS_ALIASES = {
  totalAssets: ["資產總計", "資產總額", "TotalAssets"],
  totalLiabilities: ["負債總計", "負債總額", "TotalLiabilities"],
  totalEquity: ["權益總計", "權益總額", "歸屬於母公司業主之權益合計", "股東權益總計", "Equity"],
  currentAssets: ["流動資產合計", "流動資產", "CurrentAssets"],
  currentLiabilities: ["流動負債合計", "流動負債", "CurrentLiabilities"],
  inventory: ["存貨", "存貨合計", "Inventories"],
  receivables: ["應收帳款淨額", "應收帳款", "應收票據及帳款", "AccountsReceivable"],
  payables: ["應付帳款", "應付票據及帳款", "AccountsPayable"],
  longTermInv: [
    "採用權益法之投資",
    "透過其他綜合損益按公允價值衡量之金融資產－非流動",
    "按攤銷後成本衡量之金融資產－非流動",
    "非流動金融資產",
    "InvestmentsAccountedForUsingEquityMethod",
  ],
  capitalStock: ["普通股股本", "股本合計", "股本", "OrdinaryShare"],
};

const CF_ALIASES = {
  ocf: [
    "營業活動之淨現金流入（流出）",
    "營業活動之淨現金流入(流出)",
    "營業活動之淨現金流入",
    "CashFlowsFromOperatingActivities",
  ],
  icf: [
    "投資活動之淨現金流入（流出）",
    "投資活動之淨現金流入(流出)",
    "CashProvidedByInvestingActivities",
  ],
  fcfFin: [
    "籌資活動之淨現金流入（流出）",
    "籌資活動之淨現金流入(流出)",
    "CashProvidedByFinancingActivities",
  ],
  capex: ["取得不動產、廠房及設備", "購置不動產、廠房及設備", "PropertyAndPlantAndEquipment"],
};

const REV_ALIASES = ["當月營收", "本月"];

function numOrNull(v) {
  if (v === null || v === undefined || typeof v === "boolean") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function pctChange(curr, prev) {
  if (curr === null || prev === null || prev === 0) return null;
  return Number((((curr - prev) / Math.abs(prev)) * 100).toFixed(2));
}

function ratioPct(num, den) {
  if (num === null || den === null || den === 0) return null;
  return Number(((num / den) * 100).toFixed(2));
}

function pickAccount(accountMap, aliases) {
  for (const key of aliases) {
    if (accountMap.has(key)) {
      const v = accountMap.get(key);
      if (v !== null && v !== undefined && Number.isFinite(v)) return v;
    }
  }
  return null;
}

function tableExists(db, name) {
  const row = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(name);
  return Boolean(row);
}

/**
 * Load all EAV rows for a table and deduplicate to latest release_date per (stock_symbol, stmt_date, account).
 * Returns Map<symbol, Map<stmtDate, Map<account, number>>>.
 */
function loadEavGrouped(db, tableName) {
  const bySymbol = new Map();
  if (!tableExists(db, tableName)) return bySymbol;

  const rows = db
    .prepare(
      `SELECT stock_symbol, stmt_date, release_date, account, value
       FROM ${tableName}
       WHERE stock_symbol IS NOT NULL AND stmt_date IS NOT NULL
       ORDER BY stock_symbol ASC, stmt_date ASC, release_date ASC`,
    )
    .all();

  for (const r of rows) {
    const sym = String(r.stock_symbol || "").trim().toUpperCase();
    const stmtDate = String(r.stmt_date || "").slice(0, 10);
    const account = String(r.account || "").trim();
    const val = numOrNull(r.value);
    if (!sym || !stmtDate || !account || val === null) continue;

    let symMap = bySymbol.get(sym);
    if (!symMap) {
      symMap = new Map();
      bySymbol.set(sym, symMap);
    }
    let dateMap = symMap.get(stmtDate);
    if (!dateMap) {
      dateMap = new Map();
      symMap.set(stmtDate, dateMap);
    }
    // Rows are ordered by release_date ASC, so later rows win
    dateMap.set(account, val);
  }
  return bySymbol;
}

function computeQuarterlyAnalytics(isMap, bsMap, cfMap, dailyBars) {
  const isDates = [...(isMap?.keys() || [])].sort();
  const bsDates = [...(bsMap?.keys() || [])].sort();
  const cfDates = [...(cfMap?.keys() || [])].sort();

  const quarterlyFinancials = [];
  const dupontQuarterly = [];
  const financialStructure = [];
  const liquidityRatios = [];
  const nonOpAndLtInv = [];
  const cccSeries = [];
  const evalRaw = [];

  for (const dt of isDates) {
    const isAcc = isMap.get(dt);
    const bsAcc = bsMap?.get(dt) || null;
    const rev = pickAccount(isAcc, IS_ALIASES.revenue);
    const cost = pickAccount(isAcc, IS_ALIASES.cost);
    const gp = pickAccount(isAcc, IS_ALIASES.grossProfit) ?? (rev !== null && cost !== null ? rev - cost : null);
    const sga = pickAccount(isAcc, IS_ALIASES.sga);
    const op = pickAccount(isAcc, IS_ALIASES.operatingIncome);
    const nonOp = pickAccount(isAcc, IS_ALIASES.nonOp);
    const ni = pickAccount(isAcc, IS_ALIASES.netIncome);
    const eps = pickAccount(isAcc, IS_ALIASES.eps);

    const grossMarginPct = ratioPct(gp, rev);
    const operatingMarginPct = ratioPct(op, rev);
    const netMarginPct = ratioPct(ni, rev);

    quarterlyFinancials.push({
      date: dt,
      grossMarginPct,
      operatingMarginPct,
      netMarginPct,
      eps: eps !== null ? Number(eps.toFixed(2)) : null,
      _rev: rev,
      _ni: ni,
    });

    if (bsAcc) {
      const assets = pickAccount(bsAcc, BS_ALIASES.totalAssets);
      const liab = pickAccount(bsAcc, BS_ALIASES.totalLiabilities);
      const eq = pickAccount(bsAcc, BS_ALIASES.totalEquity) ?? (assets !== null && liab !== null ? assets - liab : null);
      const ca = pickAccount(bsAcc, BS_ALIASES.currentAssets);
      const cl = pickAccount(bsAcc, BS_ALIASES.currentLiabilities);
      const inv = pickAccount(bsAcc, BS_ALIASES.inventory) ?? 0;
      const ar = pickAccount(bsAcc, BS_ALIASES.receivables);
      const ap = pickAccount(bsAcc, BS_ALIASES.payables);
      const ltInv = pickAccount(bsAcc, BS_ALIASES.longTermInv);

      if (ni !== null && rev && assets && eq && assets > 0 && eq > 0) {
        const ros = Number(((ni / rev) * 100).toFixed(2));
        const ato = Number(((rev / assets) * 100).toFixed(2));
        const em = Number((assets / eq).toFixed(2));
        const roa = Number(((ni / assets) * 100).toFixed(2));
        const roe = Number(((ni / eq) * 100).toFixed(2));
        dupontQuarterly.push({ date: dt, roe, roa, ros, ato, equity_multiplier: em });
      }

      if (assets && assets > 0 && eq !== null) {
        const effectiveLiab = liab !== null ? liab : assets - eq;
        financialStructure.push({
          date: dt,
          equityRatioPct: Number(((eq / assets) * 100).toFixed(2)),
          liabilitiesRatioPct: Number(((effectiveLiab / assets) * 100).toFixed(2)),
          equityMultiplier: eq > 0 ? Number((assets / eq).toFixed(2)) : null,
        });
      }

      if (ca !== null && cl && cl > 0) {
        liquidityRatios.push({
          date: dt,
          currentRatioPct: Number(((ca / cl) * 100).toFixed(2)),
          quickRatioPct: Number((((ca - inv) / cl) * 100).toFixed(2)),
        });
      }

      const preTaxDen = op !== null && nonOp !== null ? Math.abs(op + nonOp) : Math.abs(ni || 0);
      if ((nonOp !== null && preTaxDen > 0) || (ltInv !== null && assets && assets > 0)) {
        nonOpAndLtInv.push({
          date: dt,
          nonOpIncomeRatioPct: nonOp !== null && preTaxDen > 0 ? Number(((nonOp / preTaxDen) * 100).toFixed(2)) : 0,
          longTermInvRatioPct: ltInv !== null && assets && assets > 0 ? Number(((ltInv / assets) * 100).toFixed(2)) : 0,
        });
      }

      if (rev && rev > 0 && (cost || gp !== null)) {
        const effectiveCost = cost !== null ? cost : rev - gp;
        if (effectiveCost > 0) {
          const dio = inv > 0 ? Number(((inv / effectiveCost) * 90).toFixed(1)) : 0;
          const dso = ar !== null && ar >= 0 ? Number(((ar / rev) * 90).toFixed(1)) : 0;
          const dpo = ap !== null && ap >= 0 ? Number(((ap / effectiveCost) * 90).toFixed(1)) : 0;
          cccSeries.push({
            date: dt,
            dioDays: dio,
            dsoDays: dso,
            dpoDays: dpo,
            cccDays: Number((dio + dso - dpo).toFixed(1)),
          });
        }
      }

      evalRaw.push({
        date: dt,
        rev,
        gp,
        sga,
        inv: inv > 0 ? inv : null,
        ar,
        ap,
      });
    }
  }

  // Yearly DuPont aggregation from complete (or latest) years
  const byYear = new Map();
  for (const dt of isDates) {
    const yr = dt.slice(0, 4);
    const isAcc = isMap.get(dt);
    const bsAcc = bsMap?.get(dt);
    if (!byYear.has(yr)) byYear.set(yr, { rev: 0, ni: 0, qCount: 0, assets: null, eq: null, capStock: null });
    const agg = byYear.get(yr);
    const rev = pickAccount(isAcc, IS_ALIASES.revenue);
    const ni = pickAccount(isAcc, IS_ALIASES.netIncome);
    if (rev !== null) agg.rev += rev;
    if (ni !== null) agg.ni += ni;
    agg.qCount += 1;
    if (bsAcc) {
      const a = pickAccount(bsAcc, BS_ALIASES.totalAssets);
      const l = pickAccount(bsAcc, BS_ALIASES.totalLiabilities);
      const e = pickAccount(bsAcc, BS_ALIASES.totalEquity) ?? (a !== null && l !== null ? a - l : null);
      const cs = pickAccount(bsAcc, BS_ALIASES.capitalStock);
      if (a) agg.assets = a;
      if (e) agg.eq = e;
      if (cs) agg.capStock = cs;
    }
  }

  const dupontYearly = [];
  const priceByYear = new Map();
  for (const bar of dailyBars || []) {
    const yr = String(bar.tradeDate || "").slice(0, 4);
    if (!yr) continue;
    const prev = priceByYear.get(yr);
    if (!prev) {
      priceByYear.set(yr, { high: bar.high, low: bar.low });
    } else {
      prev.high = Math.max(prev.high, bar.high);
      prev.low = Math.min(prev.low, bar.low);
    }
  }

  const stratYearly = [];
  for (const [yr, agg] of [...byYear.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    if (agg.qCount < 4) continue;
    if (agg.rev > 0 && agg.assets && agg.eq && agg.assets > 0 && agg.eq > 0) {
      const ros = Number(((agg.ni / agg.rev) * 100).toFixed(2));
      const ato = Number(((agg.rev / agg.assets) * 100).toFixed(2));
      const em = Number((agg.assets / agg.eq).toFixed(2));
      const roa = Number(((agg.ni / agg.assets) * 100).toFixed(2));
      const roe = Number(((agg.ni / agg.eq) * 100).toFixed(2));
      dupontYearly.push({ date: `${yr}-12-31`, roe, roa, ros, ato, equity_multiplier: em });

      const py = priceByYear.get(yr);
      const shares = agg.capStock && agg.capStock > 0 ? agg.capStock / 10 : null;
      const bv = shares && shares > 0 ? Number((agg.eq / shares).toFixed(2)) : null;
      if (py && bv && bv > 0 && roe > 0 && py.high > 0 && py.low > 0) {
        stratYearly.push({
          year: yr,
          roePct: roe,
          highPrice: Number(py.high.toFixed(2)),
          lowPrice: Number(py.low.toFixed(2)),
          bookValue: bv,
          highExpectedRoePct: Number((roe / (py.high / bv)).toFixed(2)),
          lowExpectedRoePct: Number((roe / (py.low / bv)).toFixed(2)),
        });
      }
    }
  }

  let expectedPriceRange = null;
  if (stratYearly.length >= 2) {
    const recent = stratYearly.slice(-6);
    const avgHigh = recent.reduce((a, b) => a + b.highExpectedRoePct, 0) / recent.length;
    const avgLow = recent.reduce((a, b) => a + b.lowExpectedRoePct, 0) / recent.length;
    const lastYr = recent[recent.length - 1];
    expectedPriceRange = {
      expectedHigh: avgHigh > 0 ? Number(((lastYr.roePct / avgHigh) * lastYr.bookValue).toFixed(2)) : null,
      expectedLow: avgLow > 0 ? Number(((lastYr.roePct / avgLow) * lastYr.bookValue).toFixed(2)) : null,
      avgHighExpectedRoePct: Number(avgHigh.toFixed(2)),
      avgLowExpectedRoePct: Number(avgLow.toFixed(2)),
      latestRoePct: lastYr.roePct,
      latestBookValue: lastYr.bookValue,
      yearly: recent,
    };
  }

  // Cash flow (decumulate YTD cumulative cash flows per year)
  const cashFlowSeries = [];
  const prevCfByYear = new Map();
  for (const dt of cfDates) {
    const yr = dt.slice(0, 4);
    const acc = cfMap.get(dt);
    const ocfYtd = pickAccount(acc, CF_ALIASES.ocf);
    const icfYtd = pickAccount(acc, CF_ALIASES.icf);
    const fcfFinYtd = pickAccount(acc, CF_ALIASES.fcfFin);
    const capexYtd = pickAccount(acc, CF_ALIASES.capex);
    if (ocfYtd === null && icfYtd === null && fcfFinYtd === null) continue;

    const prev = prevCfByYear.get(yr) || { ocf: 0, icf: 0, fcfFin: 0, capex: 0 };
    const ocf = ocfYtd !== null ? ocfYtd - prev.ocf : 0;
    const icf = icfYtd !== null ? icfYtd - prev.icf : 0;
    const fcfFin = fcfFinYtd !== null ? fcfFinYtd - prev.fcfFin : 0;
    const capex = capexYtd !== null ? capexYtd - prev.capex : 0;
    prevCfByYear.set(yr, {
      ocf: ocfYtd ?? prev.ocf,
      icf: icfYtd ?? prev.icf,
      fcfFin: fcfFinYtd ?? prev.fcfFin,
      capex: capexYtd ?? prev.capex,
    });
    const freeCf = ocf + (capex < 0 ? capex : -Math.abs(capex));
    cashFlowSeries.push({
      date: dt,
      ocfBn: Number((ocf / 1e8).toFixed(2)),
      icfBn: Number((icf / 1e8).toFixed(2)),
      fcfFinBn: Number((fcfFin / 1e8).toFixed(2)),
      freeCfBn: Number((freeCf / 1e8).toFixed(2)),
    });
  }

  // Evaluation Index (5 earnings-quality warning indices vs prior 1-2yr same-quarter avg)
  const evaluationIndex = [];
  const evalByDate = new Map(evalRaw.map((r) => [r.date, r]));
  for (const row of evalRaw) {
    const yr = Number(row.date.slice(0, 4));
    const md = row.date.slice(4);
    const priors = [`${yr - 1}${md}`, `${yr - 2}${md}`].map((d) => evalByDate.get(d)).filter(Boolean);
    if (!priors.length || !row.rev) continue;
    const avg = (fn) => {
      const vals = priors.map(fn).filter((v) => v !== null && v !== undefined && Number.isFinite(v));
      return vals.length ? vals.reduce((a, b) => a + b, 0) / vals.length : null;
    };
    const revBase = avg((p) => p.rev);
    if (!revBase || revBase === 0) continue;
    const revChg = (row.rev - revBase) / Math.abs(revBase);

    const calcIndex = (curr, baseFn, invert = false) => {
      const base = avg(baseFn);
      if (curr === null || base === null || base === 0) return null;
      const itemChg = (curr - base) / Math.abs(base);
      const rawIdx = invert ? (revChg - itemChg) * 100 : (itemChg - revChg) * 100;
      return Number(rawIdx.toFixed(2));
    };

    evaluationIndex.push({
      date: row.date,
      inventoryIdx: calcIndex(row.inv, (p) => p.inv, false),
      receivableIdx: calcIndex(row.ar, (p) => p.ar, false),
      grossProfitIdx: calcIndex(row.gp, (p) => p.gp, true),
      sgaIdx: calcIndex(row.sga, (p) => p.sga, false),
      payableIdx: calcIndex(row.ap, (p) => p.ap, true),
    });
  }

  // Headline TTM metrics
  const recent4 = quarterlyFinancials.slice(-4);
  const ttmEpsVals = recent4.map((q) => q.eps).filter((v) => v !== null);
  const ttmEps = ttmEpsVals.length ? Number(ttmEpsVals.reduce((a, b) => a + b, 0).toFixed(2)) : null;

  const latestBsDate = bsDates[bsDates.length - 1];
  const latestBs = latestBsDate ? bsMap.get(latestBsDate) : null;
  const latestAssets = latestBs ? pickAccount(latestBs, BS_ALIASES.totalAssets) : null;
  const latestLiab = latestBs ? pickAccount(latestBs, BS_ALIASES.totalLiabilities) : null;
  const latestEq = latestBs
    ? pickAccount(latestBs, BS_ALIASES.totalEquity) ?? (latestAssets !== null && latestLiab !== null ? latestAssets - latestLiab : null)
    : null;
  const debtRatioPct =
    latestAssets && latestAssets > 0 && latestLiab !== null
      ? Number(((latestLiab / latestAssets) * 100).toFixed(2))
      : null;

  const ttmNiVals = recent4.map((q) => q._ni).filter((v) => v !== null);
  const ttmNi = ttmNiVals.length === 4 ? ttmNiVals.reduce((a, b) => a + b, 0) : null;
  const roePct =
    ttmNi !== null && latestEq && latestEq > 0
      ? Number(((ttmNi / latestEq) * 100).toFixed(2))
      : (dupontYearly[dupontYearly.length - 1]?.roe ?? null);

  return {
    quarterlyFinancials: quarterlyFinancials.slice(-12).map(({ _rev, _ni, ...rest }) => rest),
    dupont: {
      quarterly: dupontQuarterly.slice(-16),
      yearly: dupontYearly.slice(-8),
    },
    financialStructure: financialStructure.slice(-12),
    liquidityRatios: liquidityRatios.slice(-12),
    nonOpAndLtInv: nonOpAndLtInv.slice(-12),
    cashFlowSeries: cashFlowSeries.slice(-12),
    cccSeries: cccSeries.slice(-12),
    evaluationIndex: evaluationIndex.slice(-12),
    expectedPriceRange,
    ttmEps,
    debtRatioPct,
    roePct,
    latestQ: quarterlyFinancials[quarterlyFinancials.length - 1] || null,
  };
}

function mergeDailyPrices(existingDoc, pyBars, hasDailyPriceRows) {
  const existingBars = Array.isArray(existingDoc?.dailyPrices) ? existingDoc.dailyPrices : [];
  const existingIsReal = Boolean(existingDoc?.dailyPricesLive || existingBars.length >= 200);

  if (!pyBars.length) {
    return { dailyPrices: existingBars, dailyPricesLive: existingIsReal };
  }

  if (existingIsReal) {
    const byDate = new Map();
    for (const bar of existingBars) {
      if (bar?.tradeDate && bar.close > 0) byDate.set(bar.tradeDate, bar);
    }
    for (const bar of pyBars) {
      if (bar?.tradeDate && bar.close > 0) byDate.set(bar.tradeDate, bar);
    }
    const merged = [...byDate.values()]
      .sort((a, b) => String(a.tradeDate).localeCompare(String(b.tradeDate)))
      .slice(-250);
    return { dailyPrices: merged, dailyPricesLive: true };
  }

  return {
    dailyPrices: pyBars.slice(-250),
    dailyPricesLive: Boolean(hasDailyPriceRows && pyBars.length >= 30),
  };
}

/**
 * Import all stocks from the Python CLI SQLite DB (`stockcat/data/stockcat.db`)
 * into the Web dashboard SQLite store (`stockStore`).
 */
export async function importFromPythonSqlite({
  pythonDbPath = process.env.PYTHON_SQLITE_PATH || DEFAULT_PYTHON_SQLITE_PATH,
  stockStore,
}) {
  const startedAt = Date.now();
  const resolvedPath = path.resolve(pythonDbPath);
  if (!fs.existsSync(resolvedPath)) {
    throw new Error(
      `Python SQLite database not found at ${resolvedPath}. Run "stockcat sync" from the repo root first.`,
    );
  }

  const { DatabaseSync } = await import("node:sqlite");
  const pyDb = new DatabaseSync(resolvedPath, { readOnly: true });

  try {
    // 1. Stock symbol metadata (latest release_date per symbol)
    const profiles = new Map();
    if (tableExists(pyDb, "stock_symbol")) {
      const symRows = pyDb
        .prepare(
          `SELECT stock_symbol, stock_name, market_category, industry_category, cfi_code, release_date
           FROM stock_symbol
           ORDER BY release_date ASC`,
        )
        .all();
      for (const r of symRows) {
        const sym = String(r.stock_symbol || "").trim().toUpperCase();
        if (!/^[A-Za-z0-9]{4,10}$/.test(sym)) continue;
        profiles.set(sym, {
          name: r.stock_name || sym,
          market: r.market_category || "",
          industry: r.industry_category || "",
          cfiCode: r.cfi_code || "",
        });
      }
    }

    // 2. Daily prices (fallback to weekly_price if daily_price is empty)
    const dailyBySym = new Map();
    const loadPriceTable = (tableName) => {
      if (!tableExists(pyDb, tableName)) return;
      const rows = pyDb
        .prepare(
          `SELECT stock_symbol, trade_date, open_price, high_price, low_price, close_price, volume, spread
           FROM ${tableName}
           WHERE close_price IS NOT NULL AND close_price > 0
           ORDER BY stock_symbol ASC, trade_date ASC`,
        )
        .all();
      for (const r of rows) {
        const sym = String(r.stock_symbol || "").trim().toUpperCase();
        const tradeDate = String(r.trade_date || "").slice(0, 10);
        const close = numOrNull(r.close_price);
        if (!sym || !tradeDate || close === null || close <= 0) continue;
        let arr = dailyBySym.get(sym);
        if (!arr) {
          arr = [];
          dailyBySym.set(sym, arr);
        }
        arr.push({
          tradeDate,
          open: numOrNull(r.open_price) || close,
          high: numOrNull(r.high_price) || close,
          low: numOrNull(r.low_price) || close,
          close,
          volume: numOrNull(r.volume) ?? 0,
          spread: Number((numOrNull(r.spread) ?? 0).toFixed(2)),
        });
      }
    };
    loadPriceTable("daily_price");
    const hasDailyPriceRows = dailyBySym.size > 0;
    if (!hasDailyPriceRows) {
      loadPriceTable("weekly_price");
    }

    // 3. Latest valuation per symbol
    const valBySym = new Map();
    if (tableExists(pyDb, "valuation")) {
      const valRows = pyDb
        .prepare(
          `SELECT stock_symbol, trade_date, pe_ratio, pb_ratio, dividend_yield
           FROM valuation
           ORDER BY stock_symbol ASC, trade_date ASC`,
        )
        .all();
      for (const r of valRows) {
        const sym = String(r.stock_symbol || "").trim().toUpperCase();
        if (!sym) continue;
        valBySym.set(sym, {
          tradeDate: String(r.trade_date || "").slice(0, 10),
          peRatio: numOrNull(r.pe_ratio),
          pbRatio: numOrNull(r.pb_ratio),
          dividendYieldPct: numOrNull(r.dividend_yield),
        });
      }
    }

    // 4. EAV tables
    const revBySym = loadEavGrouped(pyDb, "operating_revenue");
    const isBySym = loadEavGrouped(pyDb, "income_statement");
    const bsBySym = loadEavGrouped(pyDb, "balance_sheet");
    const cfBySym = loadEavGrouped(pyDb, "cash_flow");
    const divBySym = loadEavGrouped(pyDb, "dividend_policy");
    const capBySym = loadEavGrouped(pyDb, "capital_increase_history");

    // Determine all symbols that actually have price, valuation, or financial data
    const activeSymbols = new Set([
      ...dailyBySym.keys(),
      ...valBySym.keys(),
      ...revBySym.keys(),
      ...isBySym.keys(),
      ...bsBySym.keys(),
      ...cfBySym.keys(),
      ...divBySym.keys(),
      ...capBySym.keys(),
    ]);

    // If only stock_symbol was populated, include common stocks (ESVUFR)
    if (!activeSymbols.size && profiles.size) {
      for (const [sym, p] of profiles.entries()) {
        if (!p.cfiCode || p.cfiCode === "ESVUFR") activeSymbols.add(sym);
      }
    }

    const existingStocks = await stockStore.getAllStocks();
    const existingBySym = new Map(existingStocks.map((s) => [s.symbol, s]));
    const nowIso = new Date().toISOString();

    const toUpsert = [];
    let withDailyPrices = 0;
    let withFundamentals = 0;

    for (const sym of [...activeSymbols].sort()) {
      if (!/^[A-Za-z0-9]{4,10}$/.test(sym)) continue;
      const existing = existingBySym.get(sym) || null;
      const prof = profiles.get(sym);

      // Filter out non-common-stock symbols (e.g. warrants/ETFs) unless already tracked or has financials
      if (prof?.cfiCode && prof.cfiCode !== "ESVUFR" && !existing && !isBySym.has(sym) && !bsBySym.has(sym)) {
        continue;
      }

      const pyBars = (dailyBySym.get(sym) || []).slice(-250);
      const { dailyPrices, dailyPricesLive } = mergeDailyPrices(existing, pyBars, hasDailyPriceRows);
      const lastBar = dailyPrices[dailyPrices.length - 1] || null;
      const val = valBySym.get(sym) || null;

      const closePrice = lastBar?.close ?? existing?.closePrice ?? null;
      const spread = lastBar?.spread ?? existing?.spread ?? 0;
      const latestTradeDate = lastBar?.tradeDate || val?.tradeDate || existing?.latestTradeDate || nowIso.slice(0, 10);
      const high52w = dailyPrices.length ? Math.max(...dailyPrices.map((b) => b.high)) : (existing?.high52w ?? closePrice);
      const low52w = dailyPrices.length ? Math.min(...dailyPrices.map((b) => b.low)) : (existing?.low52w ?? closePrice);
      const prev1m = dailyPrices.length > 21 ? dailyPrices[dailyPrices.length - 22] : null;
      const prev3m = dailyPrices.length > 63 ? dailyPrices[dailyPrices.length - 64] : null;
      const return1mPct = pctChange(closePrice, prev1m?.close ?? null) ?? existing?.return1mPct ?? null;
      const return3mPct = pctChange(closePrice, prev3m?.close ?? null) ?? existing?.return3mPct ?? null;

      // Monthly revenue
      const symRevMap = revBySym.get(sym);
      let monthlyRevenue = existing?.monthlyRevenue || [];
      if (symRevMap?.size) {
        const rawMonths = [];
        for (const [dt, accMap] of [...symRevMap.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
          const v = pickAccount(accMap, REV_ALIASES);
          if (v !== null && v > 0) {
            rawMonths.push({ month: dt.slice(0, 7), rawVal: v });
          }
        }
        if (rawMonths.length) {
          // FinMind stores TWD (>= 1e6 for normal firms), legacy MOPS stores 1000 TWD
          const medianVal = rawMonths[Math.floor(rawMonths.length / 2)].rawVal;
          const divisor = medianVal > 1e6 ? 1e9 : 1e6;
          const baseRev = rawMonths.map((m) => ({
            month: m.month,
            revenueBn: Number((m.rawVal / divisor).toFixed(3)),
            yoyPct: null,
            momPct: null,
          }));
          monthlyRevenue = enrichMonthlyRevenue(baseRev).slice(-36);
        }
      }
      const latestRev = monthlyRevenue[monthlyRevenue.length - 1] || null;

      // Dividends
      const symDivMap = divBySym.get(sym);
      let annualDividends = existing?.annualDividends || [];
      if (symDivMap?.size) {
        const byYr = new Map();
        for (const [dt, accMap] of symDivMap.entries()) {
          const yr = dt.slice(0, 4);
          const cash = pickAccount(accMap, ["現金股利"]) ?? 0;
          const stock = (pickAccount(accMap, ["盈餘配股"]) ?? 0) + (pickAccount(accMap, ["公積配股"]) ?? 0);
          const cur = byYr.get(yr) || { year: yr, cashDividend: 0, stockDividend: 0 };
          cur.cashDividend = Number((cur.cashDividend + cash).toFixed(2));
          cur.stockDividend = Number((cur.stockDividend + stock).toFixed(2));
          byYr.set(yr, cur);
        }
        annualDividends = [...byYr.values()]
          .sort((a, b) => a.year.localeCompare(b.year))
          .slice(-10);
      }
      const latestDiv = annualDividends[annualDividends.length - 1] || null;
      let dividendStreakYears = 0;
      for (let i = annualDividends.length - 1; i >= 0; i -= 1) {
        if ((annualDividends[i].cashDividend || 0) + (annualDividends[i].stockDividend || 0) > 0) {
          dividendStreakYears += 1;
        } else {
          break;
        }
      }

      // Capital increase history
      const symCapMap = capBySym.get(sym);
      let capitalStructure = existing?.capitalStructure || [];
      if (symCapMap?.size) {
        const byYr = new Map();
        for (const [dt, accMap] of [...symCapMap.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
          const yr = dt.slice(0, 4);
          const cash = pickAccount(accMap, ["現金增資"]) ?? 0;
          const earn = pickAccount(accMap, ["盈餘轉增資"]) ?? 0;
          const surp = pickAccount(accMap, ["公積及其他"]) ?? 0;
          const total = cash + earn + surp;
          if (total <= 0) continue;
          byYr.set(yr, {
            year: yr,
            cashBn: Number(cash.toFixed(2)),
            earningsBn: Number(earn.toFixed(2)),
            surplusBn: Number(surp.toFixed(2)),
            totalBn: Number(total.toFixed(2)),
            cashPct: Number(((cash / total) * 100).toFixed(2)),
            earningsPct: Number(((earn / total) * 100).toFixed(2)),
            surplusPct: Number(((surp / total) * 100).toFixed(2)),
          });
        }
        if (byYr.size) {
          capitalStructure = [...byYr.values()].sort((a, b) => a.year.localeCompare(b.year));
        }
      }

      // Financials & DuPont
      const symIs = isBySym.get(sym);
      const symBs = bsBySym.get(sym);
      const symCf = cfBySym.get(sym);
      const hasPyFinancials = Boolean(symIs?.size && symBs?.size);
      const computed = hasPyFinancials
        ? computeQuarterlyAnalytics(symIs, symBs, symCf, dailyPrices)
        : null;

      const grossMarginPct = computed?.latestQ?.grossMarginPct ?? existing?.grossMarginPct ?? null;
      const operatingMarginPct = computed?.latestQ?.operatingMarginPct ?? existing?.operatingMarginPct ?? null;
      const netMarginPct = computed?.latestQ?.netMarginPct ?? existing?.netMarginPct ?? null;
      const roePct = computed?.roePct ?? existing?.roePct ?? null;
      const debtRatioPct = computed?.debtRatioPct ?? existing?.debtRatioPct ?? null;
      const ttmEps = computed?.ttmEps ?? existing?.ttmEps ?? null;
      const peRatio = val?.peRatio ?? existing?.peRatio ?? (closePrice && ttmEps && ttmEps > 0 ? Number((closePrice / ttmEps).toFixed(2)) : null);
      const pbRatio = val?.pbRatio ?? existing?.pbRatio ?? null;
      const dividendYieldPct = val?.dividendYieldPct ?? existing?.dividendYieldPct ?? null;

      const dupont =
        computed?.dupont?.quarterly?.length || computed?.dupont?.yearly?.length
          ? computed.dupont
          : (existing?.dupont || (netMarginPct !== null || roePct !== null ? buildDupontFromMetrics(netMarginPct, roePct, debtRatioPct) : { quarterly: [], yearly: [] }));

      const stockDoc = {
        symbol: sym,
        name: prof?.name || existing?.name || sym,
        market: prof?.market || existing?.market || "上市",
        industry: prof?.industry || existing?.industry || "未分類",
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
        revenueYoyPct: latestRev?.yoyPct ?? existing?.revenueYoyPct ?? null,
        revenueMomPct: latestRev?.momPct ?? existing?.revenueMomPct ?? null,
        grossMarginPct,
        operatingMarginPct,
        netMarginPct,
        roePct,
        debtRatioPct,
        ttmEps,
        latestCashDividend: latestDiv?.cashDividend ?? existing?.latestCashDividend ?? null,
        dividendStreakYears: dividendStreakYears || existing?.dividendStreakYears || 0,
        dailyPrices: dailyPrices.length ? dailyPrices : (closePrice ? buildDailySeries(closePrice, low52w, high52w) : []),
        monthlyRevenue,
        quarterlyFinancials: computed?.quarterlyFinancials?.length
          ? computed.quarterlyFinancials
          : (existing?.quarterlyFinancials || []),
        dupont,
        financialStructure: computed?.financialStructure?.length
          ? computed.financialStructure
          : (existing?.financialStructure || []),
        liquidityRatios: computed?.liquidityRatios?.length
          ? computed.liquidityRatios
          : (existing?.liquidityRatios || []),
        nonOpAndLtInv: computed?.nonOpAndLtInv?.length
          ? computed.nonOpAndLtInv
          : (existing?.nonOpAndLtInv || []),
        cashFlowSeries: computed?.cashFlowSeries?.length
          ? computed.cashFlowSeries
          : (existing?.cashFlowSeries || []),
        cccSeries: computed?.cccSeries?.length
          ? computed.cccSeries
          : (existing?.cccSeries || []),
        capitalStructure,
        evaluationIndex: computed?.evaluationIndex?.length
          ? computed.evaluationIndex
          : (existing?.evaluationIndex || []),
        expectedPriceRange: computed?.expectedPriceRange || existing?.expectedPriceRange || null,
        annualDividends,
        dailyPricesLive,
        fundamentalsLive: Boolean(hasPyFinancials || existing?.fundamentalsLive),
        source: "python-sqlite",
        updatedAt: nowIso,
      };

      // Only fill baseline extended analytics if the stock already had fundamental inputs or no live data
      if (!stockDoc.financialStructure.length && stockDoc.debtRatioPct !== null) {
        const ext = buildExtendedAnalyticsFromMetrics(stockDoc);
        if (!stockDoc.financialStructure.length) stockDoc.financialStructure = ext.financialStructure;
        if (!stockDoc.liquidityRatios.length) stockDoc.liquidityRatios = ext.liquidityRatios;
        if (!stockDoc.nonOpAndLtInv.length) stockDoc.nonOpAndLtInv = ext.nonOpAndLtInv;
        if (!stockDoc.cashFlowSeries.length) stockDoc.cashFlowSeries = ext.cashFlowSeries;
        if (!stockDoc.cccSeries.length) stockDoc.cccSeries = ext.cccSeries;
        if (!stockDoc.capitalStructure.length) stockDoc.capitalStructure = ext.capitalStructure;
        if (!stockDoc.evaluationIndex.length) stockDoc.evaluationIndex = ext.evaluationIndex;
        if (!stockDoc.expectedPriceRange) stockDoc.expectedPriceRange = ext.expectedPriceRange;
      }

      if (pyBars.length > 0) withDailyPrices += 1;
      if (hasPyFinancials) withFundamentals += 1;
      toUpsert.push(stockDoc);
    }

    if (toUpsert.length) {
      await stockStore.setStocksBatch(toUpsert);
    }

    const totalStocks = (await stockStore.getAllStocks()).length;
    return {
      pythonDbPath: resolvedPath,
      importedCount: toUpsert.length,
      withDailyPrices,
      withFundamentals,
      totalStocks,
      durationMs: Date.now() - startedAt,
    };
  } finally {
    pyDb.close();
  }
}
