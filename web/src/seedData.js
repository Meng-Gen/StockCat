// Baseline Taiwan stock fundamental & weekly price/valuation records used to seed
// Firestore on first boot before live TWSE / TPEx / FinMind sync refreshes them.

function buildWeeklySeries(endClose, low52w, high52w, weeks = 26) {
  const series = [];
  const baseDate = new Date("2026-12-11T00:00:00Z"); // Friday
  const startPrice = Number((low52w + (high52w - low52w) * 0.35).toFixed(2));
  for (let i = weeks - 1; i >= 0; i--) {
    const tradeDate = new Date(baseDate.getTime() - i * 7 * 86400000);
    const weekDate = new Date(tradeDate.getTime() - 4 * 86400000); // Monday
    const progress = (weeks - 1 - i) / Math.max(weeks - 1, 1);
    const wave = Math.sin(progress * Math.PI * 2.5) * (high52w - low52w) * 0.14;
    let close = startPrice + (endClose - startPrice) * progress + wave;
    if (i === 0) close = endClose;
    close = Math.max(low52w, Math.min(high52w, Number(close.toFixed(2))));
    const open = Number((close * (1 - 0.008 * Math.cos(i))).toFixed(2));
    const high = Number(Math.min(high52w, Math.max(open, close) * 1.018).toFixed(2));
    const low = Number(Math.max(low52w, Math.min(open, close) * 0.982).toFixed(2));
    series.push({
      weekDate: weekDate.toISOString().slice(0, 10),
      tradeDate: tradeDate.toISOString().slice(0, 10),
      open,
      high,
      low,
      close,
      volume: Math.round(12000000 + Math.abs(Math.sin(i + endClose)) * 28000000),
    });
  }
  return series;
}

function buildMonthlyRevenue(latestBn, yoyPct, momPct) {
  const months = [
    "2026-01", "2026-02", "2026-03", "2026-04", "2026-05", "2026-06",
    "2026-07", "2026-08", "2026-09", "2026-10", "2026-11",
  ];
  return months.map((m, idx) => {
    const scale = 0.86 + (idx / (months.length - 1)) * 0.14 + Math.sin(idx * 1.1) * 0.04;
    const revenueBn = idx === months.length - 1 ? latestBn : Number((latestBn * scale).toFixed(1));
    const yoy = idx === months.length - 1 ? yoyPct : Number((yoyPct * (0.7 + 0.3 * Math.cos(idx))).toFixed(1));
    const mom = idx === months.length - 1 ? momPct : Number((Math.sin(idx * 1.7) * 6.5).toFixed(1));
    return { month: m, revenueBn, yoyPct: yoy, momPct: mom };
  });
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
    return {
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
      weeklyPrices: buildWeeklySeries(closePrice, low52w, high52w),
      monthlyRevenue: buildMonthlyRevenue(latestRevBn, revenueYoyPct, revenueMomPct),
      quarterlyFinancials: buildQuarters(grossMarginPct, operatingMarginPct, netMarginPct, ttmEps),
      dupont: buildDupontFromMetrics(netMarginPct, roePct, debtRatioPct),
      annualDividends: buildDividends(latestCashDividend, stockDiv),
      source: "baseline",
      updatedAt,
    };
  });
}
