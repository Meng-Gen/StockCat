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
