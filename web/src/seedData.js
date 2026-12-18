// Baseline Taiwan stock fundamental & daily price/valuation records used to seed
// Firestore on first boot before live TWSE / TPEx / FinMind sync refreshes them.

export function buildDailySeries(endClose, low52w, high52w, days = 180) {
  const safeClose = Number.isFinite(Number(endClose)) && Number(endClose) > 0 ? Number(endClose) : 100;
  const safeLow = Number.isFinite(Number(low52w)) && Number(low52w) > 0 ? Number(low52w) : safeClose * 0.78;
  const safeHigh = Number.isFinite(Number(high52w)) && Number(high52w) > safeLow ? Number(high52w) : safeClose * 1.15;
  const dates = [];
  const cursor = new Date("2026-12-17T00:00:00Z");
  while (dates.length < days) {
    const dow = cursor.getUTCDay();
    if (dow !== 0 && dow !== 6) {
      dates.push(cursor.toISOString().slice(0, 10));
    }
    cursor.setUTCDate(cursor.getUTCDate() - 1);
  }
  dates.reverse();

  const startPrice = Number((safeLow + (safeHigh - safeLow) * 0.35).toFixed(2));
  let prevClose = startPrice;
  return dates.map((tradeDate, idx) => {
    const progress = idx / Math.max(dates.length - 1, 1);
    const wave =
      Math.sin(progress * Math.PI * 3.2) * (safeHigh - safeLow) * 0.12 +
      Math.cos(idx * 0.45) * (safeHigh - safeLow) * 0.025;
    let close = startPrice + (safeClose - startPrice) * progress + wave;
    if (idx === dates.length - 1) close = safeClose;
    close = Math.max(safeLow, Math.min(safeHigh, Number(close.toFixed(2))));
    const open = Number((prevClose * (1 + 0.003 * Math.cos(idx))).toFixed(2));
    const high = Number(Math.min(safeHigh, Math.max(open, close) * 1.012).toFixed(2));
    const low = Number(Math.max(safeLow, Math.min(open, close) * 0.988).toFixed(2));
    const spread = Number((close - prevClose).toFixed(2));
    prevClose = close;
    return {
      tradeDate,
      open,
      high,
      low,
      close,
      volume: Math.round(3500000 + Math.abs(Math.sin(idx + safeClose)) * 9000000),
      spread,
    };
  });
}

export function enrichMonthlyRevenue(series) {
  if (!Array.isArray(series) || !series.length) return [];
  const sorted = [...series].sort((a, b) => String(a.month).localeCompare(String(b.month)));
  const byMonth = new Map(sorted.map((r) => [r.month, r.revenueBn]));

  return sorted.map((row, idx) => {
    // MA3 and MA12
    const slice3 = sorted.slice(Math.max(0, idx - 2), idx + 1).map((r) => r.revenueBn).filter((v) => v !== null && v !== undefined);
    const ma3Bn = slice3.length >= 3 ? Number((slice3.reduce((a, b) => a + b, 0) / slice3.length).toFixed(2)) : null;

    const slice12 = sorted.slice(Math.max(0, idx - 11), idx + 1).map((r) => r.revenueBn).filter((v) => v !== null && v !== undefined);
    const ma12Bn = slice12.length >= 12 ? Number((slice12.reduce((a, b) => a + b, 0) / slice12.length).toFixed(2)) : null;

    // Accumulated YoY % (Jan..current month vs same months prior year)
    let accYoyPct = row.accYoyPct ?? null;
    if (accYoyPct === null && typeof row.month === "string" && row.month.includes("-")) {
      const [yStr, mStr] = row.month.split("-");
      const y = Number(yStr);
      const m = Number(mStr);
      let currSum = 0;
      let prevSum = 0;
      let complete = true;
      for (let mm = 1; mm <= m; mm++) {
        const keyCurr = `${y}-${String(mm).padStart(2, "0")}`;
        const keyPrev = `${y - 1}-${String(mm).padStart(2, "0")}`;
        const vc = byMonth.get(keyCurr);
        const vp = byMonth.get(keyPrev);
        if (vc === undefined || vp === undefined) {
          complete = false;
          break;
        }
        currSum += vc;
        prevSum += vp;
      }
      if (complete && prevSum > 0) {
        accYoyPct = Number((((currSum - prevSum) / Math.abs(prevSum)) * 100).toFixed(2));
      }
    }

    return {
      ...row,
      ma3Bn: row.ma3Bn ?? ma3Bn,
      ma12Bn: row.ma12Bn ?? ma12Bn,
      accYoyPct,
    };
  });
}

function buildMonthlyRevenue(latestBn, yoyPct, momPct) {
  // Build 35 months (2024-01 .. 2026-11) so last 24 months have full MA3, MA12, and Acc. YoY
  const months = [];
  for (const y of [2024, 2025, 2026]) {
    const maxM = y === 2026 ? 11 : 12;
    for (let m = 1; m <= maxM; m++) {
      months.push(`${y}-${String(m).padStart(2, "0")}`);
    }
  }
  const growthFactor = 1 + (Number.isFinite(yoyPct) ? yoyPct : 10) / 100;
  const raw = months.map((month, idx) => {
    const monthsAgo = months.length - 1 - idx;
    const yearsAgo = monthsAgo / 12;
    const trendScale = Math.pow(Math.max(0.55, Math.min(1.6, growthFactor)), -yearsAgo);
    const seasonal = 1 + Math.sin((idx % 12) * 0.55) * 0.06;
    const revenueBn = idx === months.length - 1
      ? latestBn
      : Number(Math.max(0.2, latestBn * trendScale * seasonal).toFixed(2));
    return { month, revenueBn };
  });

  const byMonth = new Map(raw.map((r) => [r.month, r.revenueBn]));
  const withChanges = raw.map((r, idx) => {
    const [yStr, mStr] = r.month.split("-");
    const y = Number(yStr);
    const m = Number(mStr);
    const prevM = m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, "0")}`;
    const prevY = `${y - 1}-${mStr}`;
    const pM = byMonth.get(prevM);
    const pY = byMonth.get(prevY);
    const computedMom = pM ? Number((((r.revenueBn - pM) / Math.abs(pM)) * 100).toFixed(2)) : null;
    const computedYoy = pY ? Number((((r.revenueBn - pY) / Math.abs(pY)) * 100).toFixed(2)) : null;
    return {
      month: r.month,
      revenueBn: r.revenueBn,
      momPct: idx === raw.length - 1 ? momPct : computedMom,
      yoyPct: idx === raw.length - 1 ? yoyPct : computedYoy,
    };
  });

  return enrichMonthlyRevenue(withChanges).slice(-24);
}

function buildQuarters(gm, opm, nm, ttmEps) {
  const qLabels = ["2025Q1", "2025Q2", "2025Q3", "2025Q4", "2026Q1", "2026Q2", "2026Q3"];
  const qEps = ttmEps / 4;
  return qLabels.map((q, idx) => {
    const drift = (idx - 3) * 0.45;
    return {
      quarter: q,
      grossMarginPct: Number(Math.max(1, gm + drift * 0.6).toFixed(1)),
      operatingMarginPct: Number(Math.max(0.5, opm + drift * 0.5).toFixed(1)),
      netMarginPct: Number(Math.max(0.5, nm + drift * 0.4).toFixed(1)),
      eps: Number(Math.max(0.1, qEps * (0.88 + idx * 0.04)).toFixed(2)),
    };
  });
}

function buildDividends(latestCash, stockDiv = 0) {
  return [
    { year: 2022, cashDividend: Number((latestCash * 0.72).toFixed(2)), stockDividend: stockDiv },
    { year: 2023, cashDividend: Number((latestCash * 0.82).toFixed(2)), stockDividend: stockDiv },
    { year: 2024, cashDividend: Number((latestCash * 0.92).toFixed(2)), stockDividend: stockDiv },
    { year: 2025, cashDividend: latestCash, stockDividend: stockDiv },
  ];
}

export function buildDupontFromMetrics(netMarginPct, roePct, debtRatioPct) {
  const safeRos = Number.isFinite(Number(netMarginPct)) && Number(netMarginPct) > 0 ? Number(netMarginPct) : 15;
  const safeRoe = Number.isFinite(Number(roePct)) ? Number(roePct) : 12;
  const safeDebt = Number.isFinite(Number(debtRatioPct)) ? Math.min(95, Math.max(5, Number(debtRatioPct))) : 45;
  const baseEm = 1 / (1 - safeDebt / 100);
  const baseRoa = safeRoe / baseEm;
  const baseAnnualAto = safeRos > 0 ? (baseRoa / safeRos) * 100 : 40;

  const quarterDates = [
    "2024-12-31", "2025-03-31", "2025-06-30", "2025-09-30",
    "2025-12-31", "2026-03-31", "2026-06-30", "2026-09-30",
  ];
  const quarterly = quarterDates.map((date, idx) => {
    const wave = Math.sin((idx - 2) * 0.85);
    const ros = Number(Math.max(0.5, safeRos * (0.94 + idx * 0.012 + wave * 0.03)).toFixed(2));
    const ato = Number(Math.max(0.5, (baseAnnualAto / 4) * (0.95 + idx * 0.01 + Math.cos(idx) * 0.05)).toFixed(2));
    const equity_multiplier = Number(Math.max(1.05, baseEm * (1.03 - idx * 0.004 + wave * 0.01)).toFixed(2));
    const roa = Number(((ros * ato) / 100).toFixed(2));
    const roe = Number((roa * equity_multiplier).toFixed(2));
    return { date, roe, roa, ros, ato, equity_multiplier };
  });

  const years = [2021, 2022, 2023, 2024, 2025];
  const yearly = years.map((yr, idx) => {
    const wave = Math.sin(idx * 1.1);
    const ros = Number(Math.max(0.5, safeRos * (0.88 + idx * 0.03 + wave * 0.03)).toFixed(2));
    const ato = Number(Math.max(1.0, baseAnnualAto * (0.92 + idx * 0.02 + Math.cos(idx) * 0.04)).toFixed(2));
    const equity_multiplier = Number(Math.max(1.05, baseEm * (1.04 - idx * 0.01)).toFixed(2));
    const roa = Number(((ros * ato) / 100).toFixed(2));
    const roe = Number((roa * equity_multiplier).toFixed(2));
    return { date: `${yr}-12-31`, roe, roa, ros, ato, equity_multiplier };
  });

  return { quarterly, yearly };
}

export function buildExtendedAnalyticsFromMetrics(stock) {
  const safeDebt = Number.isFinite(Number(stock?.debtRatioPct))
    ? Math.min(95, Math.max(5, Number(stock.debtRatioPct)))
    : 45;
  const safeNm = Number.isFinite(Number(stock?.netMarginPct)) ? Number(stock.netMarginPct) : 14;
  const safeOpm = Number.isFinite(Number(stock?.operatingMarginPct)) ? Number(stock.operatingMarginPct) : 16;
  const latestRevBn = Array.isArray(stock?.monthlyRevenue) && stock.monthlyRevenue.length
    ? Number(stock.monthlyRevenue[stock.monthlyRevenue.length - 1].revenueBn) || 40
    : 40;
  const isFinancial = String(stock?.industry || "").includes("金融");

  const quarterDates = [
    "2024-12-31", "2025-03-31", "2025-06-30", "2025-09-30",
    "2025-12-31", "2026-03-31", "2026-06-30", "2026-09-30",
  ];

  const financialStructure = quarterDates.map((date, idx) => {
    const wave = Math.sin(idx * 0.7) * 1.4;
    const liabilitiesRatioPct = Number(Math.min(96, Math.max(4, safeDebt + wave - idx * 0.25)).toFixed(2));
    const equityRatioPct = Number((100 - liabilitiesRatioPct).toFixed(2));
    const equityMultiplier = Number((100 / Math.max(4, equityRatioPct)).toFixed(2));
    return { date, equityRatioPct, liabilitiesRatioPct, equityMultiplier };
  });

  const baseCurrent = isFinancial ? 115 : Math.max(115, 290 - safeDebt * 1.9);
  const liquidityRatios = quarterDates.map((date, idx) => {
    const wave = Math.cos(idx * 0.8) * 10;
    const currentRatioPct = Number(Math.max(85, baseCurrent + wave + idx * 1.8).toFixed(1));
    const quickRatioPct = Number(Math.max(60, currentRatioPct * (isFinancial ? 0.92 : 0.78)).toFixed(1));
    return { date, currentRatioPct, quickRatioPct };
  });

  const nonOpBase = Number(((safeNm - safeOpm * 0.82) * 0.9).toFixed(2));
  const ltInvBase = isFinancial ? 38 : Math.max(2.5, Math.min(28, safeDebt * 0.18));
  const nonOpAndLtInv = quarterDates.map((date, idx) => ({
    date,
    nonOpIncomeRatioPct: Number((nonOpBase + Math.sin(idx * 1.1) * 3.2).toFixed(2)),
    ltInvestmentsRatioPct: Number(Math.max(0.5, ltInvBase + Math.cos(idx * 0.6) * 1.1).toFixed(2)),
  }));

  const qRevBn = latestRevBn * 3;
  const cashFlowSeries = quarterDates.map((date, idx) => {
    const scale = 0.88 + idx * 0.025 + Math.sin(idx) * 0.05;
    const netIncomeBn = Number((qRevBn * (safeNm / 100) * scale).toFixed(2));
    const operatingBn = Number((netIncomeBn * (1.28 + Math.cos(idx * 0.9) * 0.14)).toFixed(2));
    const investingBn = Number((-operatingBn * (0.48 + Math.sin(idx * 0.7) * 0.08)).toFixed(2));
    const financingBn = Number((-operatingBn * 0.24).toFixed(2));
    const freeCashFlowBn = Number((operatingBn + investingBn).toFixed(2));
    const opMinusNetIncomeBn = Number((operatingBn - netIncomeBn).toFixed(2));
    return { date, operatingBn, investingBn, financingBn, freeCashFlowBn, netIncomeBn, opMinusNetIncomeBn };
  });

  const baseDio = isFinancial ? 0 : 48;
  const baseDso = isFinancial ? 18 : 42;
  const baseDpo = isFinancial ? 12 : 34;
  const cccSeries = quarterDates.map((date, idx) => {
    const dio = isFinancial ? 0 : Number((baseDio + Math.sin(idx * 0.8) * 5.5).toFixed(1));
    const dso = Number((baseDso + Math.cos(idx * 0.7) * 4.2).toFixed(1));
    const dpo = Number((baseDpo + Math.sin(idx * 0.6 + 1) * 3.5).toFixed(1));
    const ccc = Number((dio + dso - dpo).toFixed(1));
    return { date, dio, dso, dpo, ccc };
  });

  const capYears = [2017, 2018, 2019, 2020, 2021, 2022, 2023, 2024, 2025, 2026];
  const capitalStructure = capYears.map((year, idx) => {
    const spoPct = Number(Math.max(5, 32 - idx * 1.4).toFixed(2));
    const reservePct = Number(Math.max(4, (isFinancial ? 38 : 14) + idx * 0.2).toFixed(2));
    const earningsPct = Number(Math.max(0, 100 - spoPct - reservePct).toFixed(2));
    const totalBn = Number((45 + idx * 3.5).toFixed(2));
    return {
      year,
      spoBn: Number(((totalBn * spoPct) / 100).toFixed(2)),
      spoPct,
      earningsBn: Number(((totalBn * earningsPct) / 100).toFixed(2)),
      earningsPct,
      reserveBn: Number(((totalBn * reservePct) / 100).toFixed(2)),
      reservePct,
    };
  });

  const evaluationIndex = quarterDates.map((date, idx) => ({
    date,
    inventoryIndex: isFinancial ? null : Number((Math.sin(idx * 1.1) * 7.5 - 1.5).toFixed(2)),
    receivableIndex: Number((Math.cos(idx * 0.9) * 5.8 - 1.2).toFixed(2)),
    grossProfitIndex: Number((Math.sin(idx * 0.8 + 1.2) * 4.2 - 1.8).toFixed(2)),
    sgaIndex: Number((Math.cos(idx * 1.0 + 0.5) * 6.0 - 0.8).toFixed(2)),
    payableIndex: Number((Math.sin(idx * 0.7 + 2.1) * 6.5 - 1.0).toFixed(2)),
  }));

  const safeClose = Number.isFinite(Number(stock?.closePrice)) && Number(stock.closePrice) > 0 ? Number(stock.closePrice) : 100;
  const safePb = Number.isFinite(Number(stock?.pbRatio)) && Number(stock.pbRatio) > 0 ? Number(stock.pbRatio) : 2.2;
  const safeRoe = Number.isFinite(Number(stock?.roePct)) && Number(stock.roePct) > 0 ? Number(stock.roePct) : 15;
  const latestBv = Number((safeClose / safePb).toFixed(2));
  const stratYears = [2022, 2023, 2024, 2025, 2026];
  const stratYearly = stratYears.map((year, idx) => {
    const scale = 0.68 + idx * 0.08;
    const bv = Number((latestBv * (0.72 + idx * 0.07)).toFixed(2));
    const roe = Number(Math.max(2, safeRoe * (0.86 + idx * 0.035 + Math.sin(idx) * 0.06)).toFixed(2));
    const highP = Number((safeClose * scale * (1.16 + Math.cos(idx) * 0.05)).toFixed(2));
    const lowP = Number((safeClose * scale * (0.78 + Math.sin(idx) * 0.04)).toFixed(2));
    const highExpectedRoePct = highP > 0 ? Number(((roe * bv) / highP).toFixed(2)) : null;
    const lowExpectedRoePct = lowP > 0 ? Number(((roe * bv) / lowP).toFixed(2)) : null;
    return { year, roePct: roe, highPrice: highP, lowPrice: lowP, bookValue: bv, highExpectedRoePct, lowExpectedRoePct };
  });
  const avgHighExp = stratYearly.reduce((s, r) => s + (r.highExpectedRoePct || 0), 0) / stratYearly.length;
  const avgLowExp = stratYearly.reduce((s, r) => s + (r.lowExpectedRoePct || 0), 0) / stratYearly.length;
  const lastStrat = stratYearly[stratYearly.length - 1];
  const expectedPriceRange = {
    expectedHigh: avgHighExp > 0 ? Number(((lastStrat.roePct / avgHighExp) * lastStrat.bookValue).toFixed(2)) : null,
    expectedLow: avgLowExp > 0 ? Number(((lastStrat.roePct / avgLowExp) * lastStrat.bookValue).toFixed(2)) : null,
    avgHighExpectedRoePct: Number(avgHighExp.toFixed(2)),
    avgLowExpectedRoePct: Number(avgLowExp.toFixed(2)),
    latestRoePct: lastStrat.roePct,
    latestBookValue: lastStrat.bookValue,
    yearly: stratYearly,
  };

  return {
    financialStructure,
    liquidityRatios,
    nonOpAndLtInv,
    cashFlowSeries,
    cccSeries,
    capitalStructure,
    evaluationIndex,
    expectedPriceRange,
  };
}

const RAW_SEED = [
  // ── Core 16 Tracked Leaders ────────────────────────────────────────────────
  ["2330", "台積電", "上市", "半導體業", 1085, 25, 21.8, 6.4, 1.75, 1120, 780, 6.4, 18.2, 34.2, 4.8, 57.8, 47.5, 40.2, 29.8, 34.5, 49.8, 19.0, 20, 314.0, 0],
  ["2317", "鴻海", "上市", "其他電子業", 198.5, 4.5, 15.6, 1.7, 3.12, 226, 148, 3.1, 11.4, 15.8, -2.1, 6.4, 3.1, 2.5, 11.4, 62.1, 12.7, 6.2, 18, 672.5, 0],
  ["2454", "聯發科", "上市", "半導體業", 1360, 35, 19.4, 5.1, 4.19, 1480, 1020, 4.9, 14.2, 19.6, 3.4, 48.9, 21.4, 20.1, 26.8, 36.2, 70.1, 57.0, 16, 46.8, 0],
  ["2308", "台達電", "上市", "電子零組件業", 392, 8.5, 25.1, 4.3, 1.94, 428, 305, 2.8, 9.6, 12.4, 1.9, 34.1, 12.8, 10.2, 17.5, 49.4, 15.6, 7.6, 22, 38.4, 0],
  ["2382", "廣達", "上市", "電腦及週邊設備業", 294, -3.5, 18.2, 5.4, 3.74, 338, 225, -1.8, 8.9, 41.5, 5.2, 8.2, 4.8, 4.1, 28.4, 71.2, 16.2, 11.0, 20, 142.0, 0],
  ["2881", "富邦金", "上市", "金融保險業", 91.2, 1.4, 10.4, 1.38, 3.84, 95.8, 68.5, 2.6, 10.1, 22.1, 3.1, 36.0, 31.2, 27.4, 14.2, 89.1, 8.77, 3.5, 14, 34.2, 0.5],
  ["2882", "國泰金", "上市", "金融保險業", 68.4, 0.9, 9.8, 1.15, 3.65, 72.1, 50.2, 1.9, 9.2, 18.5, 1.4, 32.5, 28.0, 24.1, 12.6, 90.4, 6.98, 2.5, 12, 31.8, 0],
  ["2891", "中信金", "上市", "金融保險業", 39.2, 0.6, 11.1, 1.62, 5.10, 41.5, 29.8, 3.4, 12.6, 14.8, 2.2, 41.0, 35.1, 29.5, 15.1, 88.6, 3.53, 2.0, 15, 18.9, 0],
  ["2412", "中華電", "上市", "通信網路業", 124.5, 0.5, 25.4, 2.52, 3.86, 129, 117, 0.8, 2.4, 3.1, 0.9, 37.2, 21.1, 17.2, 10.1, 26.8, 4.90, 4.8, 24, 19.6, 0],
  ["2303", "聯電", "上市", "半導體業", 46.8, -0.7, 11.8, 1.54, 6.41, 58.2, 43.5, -2.4, -5.8, 4.6, 1.1, 33.8, 23.4, 21.2, 13.4, 34.1, 3.96, 3.0, 10, 20.1, 0],
  ["3711", "日月光投控", "上市", "半導體業", 162.5, 3.0, 18.9, 2.21, 3.38, 188, 132, 4.2, 7.1, 7.4, 2.5, 16.5, 7.6, 6.2, 11.9, 54.8, 8.60, 5.5, 11, 54.2, 0],
  ["2603", "長榮", "上市", "航運業", 214.0, 6.5, 5.2, 0.88, 8.41, 236, 152, 5.1, 16.4, 48.2, -3.4, 38.4, 34.2, 31.0, 22.8, 46.5, 41.2, 18.0, 5, 39.5, 0],
  ["1216", "統一", "上市", "食品工業", 82.6, 1.1, 21.2, 3.45, 3.87, 89.5, 73.2, 1.5, 5.3, 9.4, 1.2, 33.1, 7.8, 4.6, 16.4, 64.2, 3.90, 3.2, 21, 55.4, 0],
  ["6669", "緯穎", "上市", "電腦及週邊設備業", 2320, 65, 17.8, 5.9, 2.84, 2890, 1710, 7.5, 19.8, 68.4, 8.1, 10.8, 8.1, 6.4, 33.6, 56.2, 130.3, 66.0, 8, 36.2, 0],
  ["6488", "環球晶", "上櫃", "半導體業", 435.0, -5.0, 14.8, 2.42, 4.37, 568, 392, -3.1, -6.2, 2.8, 0.6, 31.2, 22.8, 19.4, 16.8, 52.4, 29.4, 19.0, 11, 5.6, 0],
  ["8069", "元太", "上櫃", "光電業", 286.0, 7.5, 29.8, 6.1, 2.10, 318, 212, 4.6, 13.5, 28.4, 4.2, 51.4, 26.8, 27.9, 20.6, 33.8, 9.60, 6.0, 10, 3.4, 0],

  // ── Taiwan 50: Semiconductors, IC Design, Optics & Components ──────────────
  ["3034", "聯詠", "上市", "半導體業", 518.0, 8.0, 14.2, 4.5, 6.18, 635, 465, 2.4, 6.1, 6.8, 1.4, 41.2, 22.6, 20.4, 31.5, 36.8, 36.5, 32.0, 20, 9.4, 0],
  ["2379", "瑞昱", "上市", "半導體業", 512.0, 6.0, 18.6, 5.6, 4.69, 590, 445, 3.2, 8.4, 15.2, 2.1, 49.5, 14.2, 13.8, 28.6, 42.1, 27.5, 24.0, 18, 10.2, 0],
  ["3661", "世芯-KY", "上市", "半導體業", 2850, 55, 34.2, 8.8, 0.88, 3880, 1920, 8.2, 15.4, 42.5, 3.8, 21.8, 14.6, 13.2, 25.4, 31.5, 83.2, 25.0, 7, 4.5, 0],
  ["3008", "大立光", "上市", "光電業", 2580, 30, 14.6, 1.98, 3.22, 3080, 2210, 1.8, 5.6, 18.4, 4.1, 51.2, 40.5, 38.6, 13.8, 16.4, 176.5, 83.0, 21, 6.1, 0],
  ["2327", "國巨", "上市", "電子零組件業", 585.0, 9.0, 13.8, 2.12, 3.42, 712, 510, 2.1, 6.8, 12.6, 1.8, 34.8, 19.6, 16.4, 15.2, 51.8, 42.4, 20.0, 12, 10.8, 0],
  ["3037", "欣興", "上市", "電子零組件業", 156.0, 2.5, 24.8, 2.65, 1.92, 204, 132, 3.6, 7.2, 11.4, 2.3, 18.2, 7.8, 6.5, 10.6, 52.4, 6.3, 3.0, 14, 10.4, 0],
  ["2301", "光寶科", "上市", "電腦及週邊設備業", 104.5, 1.5, 18.1, 2.74, 4.31, 122, 92, 1.9, 4.5, 4.2, 1.1, 22.1, 9.6, 8.8, 15.8, 58.2, 5.8, 4.5, 20, 12.6, 0],
  ["2395", "研華", "上市", "電腦及週邊設備業", 358.0, 4.0, 27.6, 6.2, 2.65, 405, 315, 2.2, 5.9, 6.5, 1.6, 40.4, 16.8, 15.2, 22.4, 28.6, 13.0, 9.5, 22, 5.4, 0],

  // ── Taiwan 50: AI Servers, Networking, PC & PCB ──────────────────────────
  ["3231", "緯創", "上市", "電腦及週邊設備業", 114.5, 2.0, 17.6, 2.68, 2.88, 135, 92, 4.1, 11.2, 24.6, 3.5, 8.1, 3.8, 2.2, 15.4, 74.2, 6.5, 3.3, 15, 94.5, 0],
  ["2357", "華碩", "上市", "電腦及週邊設備業", 596.0, 12.0, 14.5, 1.78, 4.03, 645, 430, 5.2, 14.6, 21.8, 4.2, 16.4, 5.8, 5.6, 12.4, 56.8, 41.2, 24.0, 20, 54.8, 0],
  ["2345", "智邦", "上市", "通信網路業", 685.0, 18.0, 31.4, 12.4, 1.61, 745, 428, 9.4, 24.2, 32.8, 5.4, 21.5, 13.2, 11.4, 38.6, 44.2, 21.8, 11.0, 11, 10.6, 0],
  ["2376", "技嘉", "上市", "電腦及週邊設備業", 288.0, 5.5, 18.4, 4.12, 2.78, 365, 242, 3.8, 9.6, 56.4, 4.8, 11.2, 4.9, 4.2, 22.1, 61.5, 15.6, 8.0, 18, 24.2, 0],
  ["4938", "和碩", "上市", "電腦及週邊設備業", 96.8, 1.2, 14.2, 1.28, 4.34, 114, 84, 1.6, 4.8, -3.2, 1.2, 4.2, 1.4, 1.5, 9.2, 64.5, 6.8, 4.2, 14, 102.0, 0],
  ["2353", "宏碁", "上市", "電腦及週邊設備業", 41.2, 0.5, 20.6, 1.64, 4.13, 52.8, 37.5, 1.4, 3.2, 9.8, 1.5, 10.8, 2.1, 2.3, 8.1, 63.4, 2.0, 1.7, 10, 23.4, 0],
  ["2356", "英業達", "上市", "電腦及週邊設備業", 49.6, 0.8, 22.5, 2.72, 3.23, 59.5, 42.1, 2.8, 7.4, 19.2, 2.8, 5.2, 1.9, 1.3, 12.2, 76.5, 2.2, 1.6, 16, 56.2, 0],
  ["2324", "仁寶", "上市", "電腦及週邊設備業", 36.8, 0.4, 16.0, 1.26, 3.80, 41.2, 31.8, 1.2, 3.6, -2.4, 0.8, 5.0, 1.6, 1.1, 7.9, 68.2, 2.3, 1.4, 18, 82.0, 0],
  ["2383", "台光電", "上市", "電子零組件業", 548.0, 14.0, 20.4, 6.2, 2.19, 612, 398, 7.2, 18.6, 44.2, 4.6, 27.6, 18.4, 14.8, 30.2, 54.6, 26.8, 12.0, 14, 5.8, 0],
  ["3017", "奇鋐", "上市", "電腦及週邊設備業", 672.0, 16.0, 29.8, 9.2, 1.34, 795, 485, 6.4, 16.2, 26.8, 3.9, 23.2, 14.8, 11.6, 31.2, 58.4, 22.5, 9.0, 12, 6.4, 0],

  // ── Taiwan 50: Telecom ───────────────────────────────────────────────────
  ["3045", "台灣大", "上市", "通信網路業", 112.0, 0.5, 24.4, 4.15, 3.84, 118, 98, 1.1, 3.4, 8.6, 0.8, 19.4, 10.6, 6.8, 17.2, 56.4, 4.6, 4.3, 21, 16.8, 0],
  ["4904", "遠傳", "上市", "通信網路業", 89.6, 0.4, 25.6, 3.38, 3.63, 94.5, 78.2, 1.3, 4.1, 10.4, 1.1, 32.8, 14.2, 12.1, 13.4, 44.8, 3.5, 3.25, 20, 9.1, 0],

  // ── Taiwan 50: Financials ────────────────────────────────────────────────
  ["2886", "兆豐金", "上市", "金融保險業", 40.8, 0.3, 16.4, 1.62, 4.17, 43.2, 36.8, 0.9, 3.1, 8.4, 1.2, 44.2, 38.4, 34.2, 9.9, 91.2, 2.48, 1.7, 20, 7.6, 0.3],
  ["2884", "玉山金", "上市", "金融保險業", 28.4, 0.3, 16.8, 1.78, 4.23, 30.2, 24.8, 1.4, 4.6, 14.6, 1.8, 42.5, 36.2, 32.4, 10.6, 93.4, 1.69, 1.2, 18, 6.8, 0.2],
  ["2885", "元大金", "上市", "金融保險業", 33.6, 0.5, 12.4, 1.42, 4.17, 36.4, 27.2, 2.2, 7.8, 24.2, 2.4, 46.8, 39.2, 33.8, 11.6, 89.8, 2.71, 1.4, 16, 10.4, 0.2],
  ["2892", "第一金", "上市", "金融保險業", 27.9, 0.2, 15.2, 1.45, 3.41, 29.6, 25.4, 0.8, 2.9, 7.2, 0.9, 43.6, 37.5, 33.1, 9.6, 93.6, 1.83, 0.95, 19, 6.2, 0.3],
  ["5880", "合庫金", "上市", "金融保險業", 25.8, 0.2, 19.2, 1.48, 2.71, 27.8, 23.9, 0.6, 2.1, 5.6, 0.7, 40.4, 33.8, 29.4, 7.8, 94.2, 1.34, 0.7, 18, 5.4, 0.35],
  ["2880", "華南金", "上市", "金融保險業", 26.4, 0.2, 15.8, 1.62, 4.55, 28.2, 22.1, 1.2, 4.2, 11.2, 1.1, 41.8, 35.6, 31.2, 10.4, 94.0, 1.67, 1.2, 17, 5.8, 0.1],
  ["2883", "凱基金", "上市", "金融保險業", 17.4, 0.2, 9.4, 1.06, 4.02, 18.6, 12.8, 2.4, 8.6, 28.4, 2.1, 35.2, 29.8, 26.4, 11.2, 91.5, 1.85, 0.7, 12, 6.4, 0],
  ["2890", "永豐金", "上市", "金融保險業", 24.2, 0.3, 13.6, 1.46, 3.72, 26.1, 19.6, 1.8, 6.4, 16.4, 1.6, 44.5, 38.1, 33.6, 11.2, 93.2, 1.78, 0.9, 15, 5.9, 0.25],
  ["2887", "台新金", "上市", "金融保險業", 18.1, 0.2, 12.6, 1.18, 3.87, 20.4, 16.2, 1.1, 3.8, 12.8, 1.3, 39.2, 32.8, 28.4, 9.6, 92.8, 1.44, 0.7, 15, 7.2, 0.4],
  ["5871", "中租-KY", "上市", "其他業", 136.0, -1.5, 9.8, 1.48, 4.78, 192, 124, -2.2, -5.4, 4.8, 0.6, 62.4, 34.2, 24.6, 15.2, 81.4, 13.8, 6.5, 13, 8.6, 0.2],
  ["5876", "上海商銀", "上市", "金融保險業", 42.4, 0.3, 14.6, 1.08, 4.25, 48.2, 39.6, 0.7, 2.2, 3.4, 0.5, 48.6, 41.2, 36.8, 7.6, 89.2, 2.9, 1.8, 14, 4.4, 0],

  // ── Taiwan 50: Industrials, Materials, Auto, Retail & Shipping ───────────
  ["2002", "中鋼", "上市", "鋼鐵工業", 21.8, 0.2, 42.0, 1.05, 1.61, 26.8, 20.2, -1.2, -3.4, 1.2, 0.5, 5.8, 1.6, 1.2, 2.6, 51.2, 0.52, 0.35, 18, 30.2, 0],
  ["1301", "台塑", "上市", "塑膠工業", 44.2, -0.4, 38.0, 0.86, 2.26, 76.5, 41.8, -3.5, -9.2, -4.8, -1.2, 6.2, 1.4, 2.4, 2.3, 36.4, 1.16, 1.0, 22, 16.8, 0],
  ["1303", "南亞", "上市", "塑膠工業", 39.6, -0.3, 32.0, 0.88, 2.02, 66.2, 37.2, -2.8, -7.6, -2.1, 0.4, 8.6, 2.4, 3.2, 2.8, 41.8, 1.24, 0.8, 22, 21.4, 0],
  ["1326", "台化", "上市", "塑膠工業", 36.4, -0.3, 34.0, 0.68, 3.43, 62.4, 34.1, -3.1, -8.4, 1.8, -0.6, 6.4, 1.8, 2.6, 2.1, 38.2, 1.07, 1.25, 22, 28.6, 0],
  ["1101", "台泥", "上市", "水泥工業", 33.2, 0.3, 21.4, 0.96, 3.01, 36.8, 30.8, 0.9, 2.8, 28.4, 2.2, 18.6, 11.4, 8.2, 4.6, 52.4, 1.55, 1.0, 20, 12.8, 0],
  ["2207", "和泰車", "上市", "汽車工業", 624.0, 6.0, 16.4, 3.25, 3.21, 718, 568, 1.5, 4.2, 3.6, 1.1, 17.8, 10.2, 8.4, 19.8, 72.4, 38.1, 20.0, 20, 23.6, 0],
  ["2912", "統一超", "上市", "貿易百貨業", 272.0, 2.0, 24.8, 7.6, 3.31, 294, 252, 0.9, 2.6, 6.4, 0.9, 34.4, 4.6, 3.6, 30.4, 79.2, 11.0, 9.0, 22, 28.4, 0],
  ["2609", "陽明", "上市", "航運業", 74.2, 1.8, 4.8, 0.82, 6.74, 84.5, 44.2, 4.6, 14.8, 52.4, -2.8, 32.4, 27.6, 26.8, 18.4, 34.2, 15.4, 5.0, 4, 19.2, 0],
  ["2615", "萬海", "上市", "航運業", 86.5, 2.2, 6.4, 0.98, 4.05, 104, 48.6, 3.8, 12.2, 58.6, -2.2, 31.2, 25.4, 24.2, 16.2, 42.6, 13.5, 3.5, 12, 14.8, 0],
  ["2618", "長榮航", "上市", "航運業", 41.8, 0.9, 8.4, 1.88, 4.78, 44.5, 31.2, 5.2, 14.6, 11.4, 2.4, 24.6, 15.8, 12.4, 22.6, 66.8, 4.98, 2.0, 4, 18.6, 0],

  // ── Mid-Cap 100 High-Interest Leaders (TWSE) ─────────────────────────────
  ["3533", "嘉澤", "上市", "電子零組件業", 1680, 35, 21.8, 5.8, 2.08, 1860, 1180, 6.8, 17.4, 22.4, 3.6, 51.6, 32.8, 28.4, 26.8, 29.4, 77.2, 35.0, 15, 2.6, 0],
  ["2360", "致茂", "上市", "其他電子業", 398.0, 8.0, 31.2, 7.4, 2.26, 442, 252, 5.4, 14.8, 18.6, 2.9, 58.2, 24.6, 23.8, 23.4, 34.2, 12.8, 9.0, 18, 1.9, 0],
  ["3443", "創意", "上市", "半導體業", 1320, 25, 48.2, 16.2, 1.06, 1740, 1020, 4.2, 9.8, 4.6, 2.1, 31.4, 14.2, 13.8, 33.4, 48.6, 27.4, 14.0, 15, 2.2, 0],
  ["2408", "南亞科", "上市", "半導體業", 44.5, -0.6, 28.0, 0.84, 1.12, 74.5, 39.2, -4.2, -11.4, 12.4, -1.8, 8.4, -4.2, -3.6, 3.1, 18.4, 1.58, 0.5, 6, 3.1, 0],
  ["2344", "華邦電", "上市", "半導體業", 22.6, -0.3, 24.0, 1.02, 1.33, 30.4, 19.8, -2.4, -6.8, 9.2, -0.9, 29.4, 4.2, 3.8, 4.2, 46.8, 0.94, 0.3, 8, 6.8, 0],
  ["2059", "川湖", "上市", "電子零組件業", 1420, 30, 24.4, 6.4, 1.76, 1580, 960, 7.6, 19.2, 68.2, 5.8, 68.4, 58.2, 54.6, 26.4, 18.6, 58.2, 25.0, 16, 0.95, 0],
  ["1519", "華城", "上市", "電機機械", 612.0, 15.0, 38.4, 24.2, 1.14, 988, 485, 4.8, 12.6, 48.6, 6.4, 34.8, 22.6, 19.8, 56.2, 68.4, 15.9, 7.0, 10, 1.85, 0],
  ["2610", "華航", "上市", "航運業", 24.6, 0.4, 10.6, 1.76, 3.25, 26.8, 18.8, 4.1, 11.4, 9.8, 1.8, 16.4, 9.8, 7.4, 16.8, 74.2, 2.32, 0.8, 4, 17.2, 0],
  ["9910", "豐泰", "上市", "運動休閒", 138.0, 1.5, 22.4, 5.2, 3.19, 176, 128, 1.4, 3.8, 4.6, 1.2, 22.4, 9.6, 7.2, 23.2, 44.6, 6.16, 4.4, 20, 7.4, 0],

  // ── TPEx (上櫃) High-Quality Leaders ─────────────────────────────────────
  ["5274", "信驊", "上櫃", "半導體業", 3680, 80, 56.4, 26.8, 0.95, 5120, 2780, 6.2, 14.6, 94.2, 7.4, 64.2, 46.8, 39.4, 46.8, 24.2, 65.2, 35.0, 11, 0.65, 0],
  ["3529", "力旺", "上櫃", "半導體業", 2940, 60, 112.0, 68.4, 0.78, 3480, 2120, 5.4, 12.8, 21.4, 3.2, 100.0, 54.6, 51.2, 58.4, 22.6, 26.2, 23.0, 13, 0.34, 0],
  ["3293", "鈊象", "上櫃", "文化創意業", 945.0, 18.0, 29.6, 18.4, 3.70, 1140, 712, 4.8, 13.2, 31.8, 3.4, 96.2, 56.4, 49.8, 62.4, 34.8, 31.9, 35.0, 16, 1.65, 0],
  ["8299", "群聯", "上櫃", "半導體業", 524.0, 10.0, 14.8, 2.32, 3.82, 725, 468, 2.8, 7.4, 28.6, 3.1, 34.6, 12.4, 11.8, 15.8, 31.2, 35.4, 20.0, 18, 5.2, 0],
  ["5347", "世界", "上櫃", "半導體業", 96.5, 1.4, 22.8, 3.24, 4.66, 132, 78.4, 2.4, 6.8, 14.2, 1.8, 27.6, 16.8, 15.6, 14.4, 52.8, 4.23, 4.5, 16, 3.9, 0],
  ["3105", "穩懋", "上櫃", "半導體業", 118.5, 2.0, 28.4, 1.46, 1.69, 174, 108, 1.9, 4.2, 16.4, 2.2, 24.8, 7.2, 6.4, 5.2, 44.2, 4.17, 2.0, 12, 1.6, 0],
];

export function getSeedStocks() {
  const updatedAt = new Date().toISOString();
  return RAW_SEED.map((row) => {
    const [
      symbol, name, market, industry, closePrice, spread, peRatio, pbRatio,
      dividendYieldPct, high52w, low52w, return1mPct, return3mPct,
      revenueYoyPct, revenueMomPct, grossMarginPct, operatingMarginPct,
      netMarginPct, roePct, debtRatioPct, ttmEps, latestCashDividend,
      dividendStreakYears, latestRevBn, stockDiv,
    ] = row;
    const monthlyRevenue = buildMonthlyRevenue(latestRevBn, revenueYoyPct, revenueMomPct);
    const baseDoc = {
      symbol,
      name,
      market,
      industry,
      latestTradeDate: "2026-12-11",
      closePrice,
      spread,
      peRatio,
      pbRatio,
      dividendYieldPct,
      high52w,
      low52w,
      return1mPct,
      return3mPct,
      revenueYoyPct,
      revenueMomPct,
      grossMarginPct,
      operatingMarginPct,
      netMarginPct,
      roePct,
      debtRatioPct,
      ttmEps,
      latestCashDividend,
      dividendStreakYears,
      dailyPrices: buildDailySeries(closePrice, low52w, high52w),
      monthlyRevenue,
      quarterlyFinancials: buildQuarters(grossMarginPct, operatingMarginPct, netMarginPct, ttmEps),
      dupont: buildDupontFromMetrics(netMarginPct, roePct, debtRatioPct),
      annualDividends: buildDividends(latestCashDividend, stockDiv),
      source: "baseline",
      updatedAt,
    };
    return {
      ...baseDoc,
      ...buildExtendedAnalyticsFromMetrics(baseDoc),
    };
  });
}
