import { initializeApp } from "firebase/app";
import {
  GoogleAuthProvider,
  getAuth,
  onAuthStateChanged,
  signInWithPopup,
  signOut,
} from "firebase/auth";
import {
  collection,
  deleteDoc,
  doc,
  getDocs,
  getFirestore,
  onSnapshot,
  query,
  setDoc,
  where,
} from "firebase/firestore";
import Chart from "chart.js/auto";

// ── 127.0.0.1 -> localhost normalization (Firebase Auth rejects numeric IPv4) ─
const standaloneUrl = new URL(window.location.href);
if (standaloneUrl.hostname === "127.0.0.1") {
  standaloneUrl.hostname = "localhost";
  window.location.replace(standaloneUrl.toString());
}

// ── Firebase Handles (initialized at boot only when backend uses Firestore) ──
let app = null;
let auth = null;
let db = null;

const OperationType = {
  CREATE: "create",
  UPDATE: "update",
  DELETE: "delete",
  LIST: "list",
  GET: "get",
  WRITE: "write",
};

function handleFirestoreError(error, operationType, path) {
  const u = auth?.currentUser;
  const errInfo = {
    error: error instanceof Error ? error.message : String(error),
    operationType,
    path,
    authInfo: {
      userId: u?.uid ?? null,
      email: u?.email ?? null,
      emailVerified: u?.emailVerified ?? null,
      isAnonymous: u?.isAnonymous ?? null,
      tenantId: u?.tenantId ?? null,
      providerInfo:
        u?.providerData?.map((p) => ({
          providerId: p.providerId,
          email: p.email,
        })) || [],
    },
  };
  console.error("Firestore Error: ", JSON.stringify(errInfo));
  showBanner(errInfo.error, "error");
  throw new Error(JSON.stringify(errInfo));
}

// ── App State ────────────────────────────────────────────────────────────────
const state = {
  storageMode: "firestore",
  requireAuth: false,
  stocks: [],
  filtered: [],
  selectedSymbol: null,
  activeChart: "dupont",
  dupontPeriod: "quarterly",
  revenueMode: "ma",
  capitalMode: "pct",
  strategyMode: "roe",
  dailyRange: "6m",
  sidebarExpanded: false,
  sidebarPinned: false,
  watchlistOnly: false,
  filterMarket: "all",
  filterRules: [], // [{ field, op, value }]
  builderMetric: "roe",
  builderOp: ">=",
  sortField: "roe",
  sortDir: "desc",
  user: null,
  watchlists: new Map(), // symbol -> { id, ...data }
  presets: [], // [{ id, ...data }]
  chartInstance: null,
};

let unsubWatchlist = null;
let unsubPresets = null;

// ── DOM References ───────────────────────────────────────────────────────────
const els = {
  banner: document.getElementById("bannerContainer"),
  resultsSidebar: document.getElementById("resultsSidebar"),
  resultsToggleBtn: document.getElementById("resultsToggleBtn"),
  resultsHeaderToggle: document.getElementById("resultsHeaderToggle"),
  resultsCollapseBtn: document.getElementById("resultsCollapseBtn"),
  sidebarEdgeCollapse: document.getElementById("sidebarEdgeCollapse"),
  sidebarMobileCloseBtn: document.getElementById("sidebarMobileCloseBtn"),
  pinSidebarBtn: document.getElementById("pinSidebarBtn"),
  compactStockList: document.getElementById("compactStockList"),
  sidebarBackdrop: document.getElementById("sidebarBackdrop"),
  sidebarCountBadge: document.getElementById("sidebarCountBadge"),
  searchInput: document.getElementById("searchInput"),
  refreshMarketBtn: document.getElementById("refreshMarketBtn"),
  authArea: document.getElementById("authArea"),
  authGateOverlay: document.getElementById("authGateOverlay"),
  authGateMessage: document.getElementById("authGateMessage"),
  authGateError: document.getElementById("authGateError"),
  authGateSignInBtn: document.getElementById("authGateSignInBtn"),
  authGateSignOutBtn: document.getElementById("authGateSignOutBtn"),
  kpiCount: document.getElementById("kpiCount"),
  kpiWatchlist: document.getElementById("kpiWatchlist"),
  watchlistOnlyBtn: document.getElementById("watchlistOnlyBtn"),
  resetFiltersBtn: document.getElementById("resetFiltersBtn"),
  smartFilterInput: document.getElementById("smartFilterInput"),
  marketSeg: document.getElementById("marketSeg"),
  addFilterWrap: document.getElementById("addFilterWrap"),
  addFilterBtn: document.getElementById("addFilterBtn"),
  addFilterPopover: document.getElementById("addFilterPopover"),
  filterMetricPicker: document.getElementById("filterMetricPicker"),
  filterOpGroup: document.getElementById("filterOpGroup"),
  filterRuleValue: document.getElementById("filterRuleValue"),
  filterRuleUnit: document.getElementById("filterRuleUnit"),
  applyFilterRuleBtn: document.getElementById("applyFilterRuleBtn"),
  filterQuickValues: document.getElementById("filterQuickValues"),
  activeFilterPills: document.getElementById("activeFilterPills"),
  builtInPresets: document.getElementById("builtInPresets"),
  userPresetsList: document.getElementById("userPresetsList"),
  savePresetToggleBtn: document.getElementById("savePresetToggleBtn"),
  savePresetForm: document.getElementById("savePresetForm"),
  presetNameInput: document.getElementById("presetNameInput"),
  cancelSavePresetBtn: document.getElementById("cancelSavePresetBtn"),
  resultCountBadge: document.getElementById("resultCountBadge"),
  lastUpdatedLabel: document.getElementById("lastUpdatedLabel"),
  stocksTableBody: document.getElementById("stocksTableBody"),
  detailEmpty: document.getElementById("detailEmpty"),
  detailContent: document.getElementById("detailContent"),
  detailSymbol: document.getElementById("detailSymbol"),
  detailName: document.getElementById("detailName"),
  detailMeta: document.getElementById("detailMeta"),
  detailTradeDate: document.getElementById("detailTradeDate"),
  detailClose: document.getElementById("detailClose"),
  detailSpread: document.getElementById("detailSpread"),
  detailLow52: document.getElementById("detailLow52"),
  detailHigh52: document.getElementById("detailHigh52"),
  detailRet1m: document.getElementById("detailRet1m"),
  detailRet3m: document.getElementById("detailRet3m"),
  detailRangeFill: document.getElementById("detailRangeFill"),
  detailRangeMarker: document.getElementById("detailRangeMarker"),
  tileRoe: document.getElementById("tileRoe"),
  tileRoic: document.getElementById("tileRoic"),
  tileRoa: document.getElementById("tileRoa"),
  tileRos: document.getElementById("tileRos"),
  tileAto: document.getElementById("tileAto"),
  tileEm: document.getElementById("tileEm"),
  tileRevYoy: document.getElementById("tileRevYoy"),
  tileDebt: document.getElementById("tileDebt"),
  tileCurr: document.getElementById("tileCurr"),
  tileQuick: document.getElementById("tileQuick"),
  tileFcf: document.getElementById("tileFcf"),
  tileExpRoeH: document.getElementById("tileExpRoeH"),
  tileExpRoeL: document.getElementById("tileExpRoeL"),
  tileDupontPeriod: document.getElementById("tileDupontPeriod"),
  dupontControls: document.getElementById("dupontControls"),
  dupontFormula: document.getElementById("dupontFormula"),
  dupontPeriodToggle: document.getElementById("dupontPeriodToggle"),
  revenueModeToggle: document.getElementById("revenueModeToggle"),
  capitalModeToggle: document.getElementById("capitalModeToggle"),
  strategyModeToggle: document.getElementById("strategyModeToggle"),
  dailyRangeToggle: document.getElementById("dailyRangeToggle"),
  detailChartCanvas: document.getElementById("detailChart"),
  chartLegendTip: document.getElementById("chartLegendTip"),
  syncCurrentBtn: document.getElementById("syncCurrentBtn"),
  detailWatchlistBtn: document.getElementById("detailWatchlistBtn"),
  reportsList: document.getElementById("reportsList"),
};

// ── UI Helpers ───────────────────────────────────────────────────────────────
function showBanner(message, type = "info", { showOpenBrowserLink = false } = {}) {
  els.banner.innerHTML = "";
  const div = document.createElement("div");
  div.className = `banner banner-${type}`;
  const span = document.createElement("span");
  span.textContent = message;
  div.appendChild(span);

  if (showOpenBrowserLink) {
    const link = document.createElement("a");
    link.href = standaloneUrl.toString();
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    link.textContent = "Open in Browser to Sign In";
    div.appendChild(link);
  }

  const closeBtn = document.createElement("button");
  closeBtn.type = "button";
  closeBtn.className = "btn btn-ghost btn-sm";
  closeBtn.textContent = "Dismiss";
  closeBtn.addEventListener("click", () => div.remove());
  div.appendChild(closeBtn);

  els.banner.appendChild(div);
}

function fmtNum(val, suffix = "") {
  if (val === null || val === undefined || Number.isNaN(Number(val))) return "—";
  return `${Number(val).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}${suffix}`;
}

function fmtSigned(val, suffix = "") {
  if (val === null || val === undefined || Number.isNaN(Number(val))) return "—";
  const n = Number(val);
  const sign = n > 0 ? "+" : "";
  return `${sign}${n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}${suffix}`;
}

function signClass(val) {
  if (val === null || val === undefined) return "";
  if (Number(val) > 0) return "val-up";
  if (Number(val) < 0) return "val-down";
  return "";
}

function median(values) {
  const valid = values.filter((v) => v !== null && v !== undefined && Number.isFinite(Number(v)) && Number(v) > 0).map(Number).sort((a, b) => a - b);
  if (!valid.length) return null;
  const mid = Math.floor(valid.length / 2);
  return valid.length % 2 ? valid[mid] : (valid[mid - 1] + valid[mid]) / 2;
}

// ── Authentication & Storage Mode ────────────────────────────────────────────
function isLocalSqliteMode() {
  return state.storageMode === "sqlite";
}

async function ensureSignedIn() {
  if (isLocalSqliteMode()) {
    return state.user || { uid: "local", displayName: "Local SQLite" };
  }
  if (!auth) return null;
  if (auth.currentUser) return auth.currentUser;
  if (window.location.hostname === "127.0.0.1") {
    const target = new URL(window.location.href);
    target.hostname = "localhost";
    window.location.replace(target.toString());
    return null;
  }
  const inIframe = window.self !== window.top;
  try {
    const result = await signInWithPopup(auth, new GoogleAuthProvider());
    return result.user;
  } catch (err) {
    const code = err?.code || "";
    const popupFallbackCodes = new Set([
      "auth/popup-blocked",
      "auth/popup-closed-by-user",
      "auth/cancelled-popup-request",
      "auth/unauthorized-domain",
    ]);
    if (inIframe || popupFallbackCodes.has(code)) {
      showBanner(
        "Sign-in popup could not complete in this view. Open StockCat directly in a browser tab to sign in with Google.",
        "error",
        { showOpenBrowserLink: true },
      );
    } else {
      showBanner(`Sign-in failed: ${err?.message || code}`, "error");
    }
    return null;
  }
}

function renderAuthArea() {
  els.authArea.innerHTML = "";
  if (isLocalSqliteMode()) {
    const importBtn = document.createElement("button");
    importBtn.type = "button";
    importBtn.className = "btn btn-secondary btn-sm";
    importBtn.textContent = "Import Python DB";
    importBtn.title = "Import stocks, daily prices, valuations & financials from stockcat/data/stockcat.db";
    importBtn.addEventListener("click", async () => {
      const orig = importBtn.textContent;
      importBtn.disabled = true;
      importBtn.textContent = "Importing...";
      try {
        const resp = await fetch("/api/local/import-python-db", { method: "POST" });
        const json = await resp.json();
        if (!resp.ok) throw new Error(json.error || `HTTP ${resp.status}`);
        showBanner(
          `Imported ${json.importedCount} stocks (${json.withDailyPrices} daily prices, ${json.withFundamentals} full financials) from Python SQLite in ${json.durationMs}ms.`,
        );
        await loadStocks();
      } catch (err) {
        showBanner(`Import failed: ${err?.message || err}`, "error");
      } finally {
        importBtn.disabled = false;
        importBtn.textContent = orig;
      }
    });
    els.authArea.appendChild(importBtn);

    const pill = document.createElement("div");
    pill.className = "user-pill";
    pill.title = "Running locally with SQLite storage — watchlists, notes, presets, and synced stocks are saved to your local .db file.";
    const label = document.createElement("span");
    label.textContent = "Local SQLite";
    pill.appendChild(label);
    els.authArea.appendChild(pill);
    return;
  }
  if (state.user) {
    const pill = document.createElement("div");
    pill.className = "user-pill";
    if (state.user.photoURL) {
      const img = document.createElement("img");
      img.src = state.user.photoURL;
      img.alt = "";
      pill.appendChild(img);
    }
    const nameSpan = document.createElement("span");
    nameSpan.textContent = state.user.displayName || state.user.email || "Signed in";
    pill.appendChild(nameSpan);
    els.authArea.appendChild(pill);

    const outBtn = document.createElement("button");
    outBtn.type = "button";
    outBtn.className = "btn btn-ghost btn-sm";
    outBtn.textContent = "Sign out";
    outBtn.addEventListener("click", () => signOut(auth));
    els.authArea.appendChild(outBtn);
  } else {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "btn btn-primary";
    btn.textContent = "Sign in with Google";
    btn.addEventListener("click", () => ensureSignedIn());
    els.authArea.appendChild(btn);
  }
}

async function loadLocalUserData() {
  try {
    const [wlResp, presetResp] = await Promise.all([
      fetch("/api/local/watchlists"),
      fetch("/api/local/presets"),
    ]);
    if (wlResp.ok) {
      const { watchlists = [] } = await wlResp.json();
      state.watchlists.clear();
      for (const item of watchlists) {
        if (item?.symbol) state.watchlists.set(item.symbol, item);
      }
      els.kpiWatchlist.textContent = String(state.watchlists.size);
    }
    if (presetResp.ok) {
      const { presets = [] } = await presetResp.json();
      state.presets = presets;
    }
    renderUserPresets();
    applyFiltersAndRender();
    renderDetail();
  } catch (err) {
    console.error("Failed to load local SQLite user data:", err);
  }
}

async function authedFetch(url, options = {}) {
  const headers = new Headers(options.headers || {});
  if (auth?.currentUser) {
    try {
      const token = await auth.currentUser.getIdToken();
      if (token) headers.set("Authorization", `Bearer ${token}`);
    } catch (_err) {
      // Ignore token fetch error; server will return 401 if auth is required.
    }
  }
  return fetch(url, { ...options, headers });
}

function setAuthGate({ visible, error = "", showSignOut = false, message = "" } = {}) {
  if (!els.authGateOverlay) return;
  els.authGateOverlay.classList.toggle("hidden", !visible);
  if (els.authGateMessage && message) {
    els.authGateMessage.textContent = message;
  }
  if (els.authGateError) {
    els.authGateError.textContent = error;
    els.authGateError.classList.toggle("hidden", !error);
  }
  if (els.authGateSignInBtn) {
    els.authGateSignInBtn.classList.toggle("hidden", showSignOut);
  }
  if (els.authGateSignOutBtn) {
    els.authGateSignOutBtn.classList.toggle("hidden", !showSignOut);
  }
}

if (els.authGateSignInBtn) {
  els.authGateSignInBtn.addEventListener("click", () => {
    setAuthGate({ visible: true, error: "" });
    ensureSignedIn();
  });
}
if (els.authGateSignOutBtn) {
  els.authGateSignOutBtn.addEventListener("click", () => {
    if (auth) signOut(auth);
  });
}

function schedulePartialStocksRefresh(attempt = 0) {
  if (attempt >= 3 || state.stocks.length === 0 || state.stocks.length >= 1500) return;
  setTimeout(async () => {
    if (state.stocks.length >= 1500) return;
    if (state.requireAuth && !auth?.currentUser) return;
    await loadStocks();
    schedulePartialStocksRefresh(attempt + 1);
  }, 10000);
}

function initFirebaseBackend(firebaseConfig) {
  app = initializeApp(firebaseConfig);
  auth = getAuth(app);
  db = getFirestore(app, firebaseConfig.firestoreDatabaseId);

  onAuthStateChanged(auth, async (user) => {
    state.user = user;
    renderAuthArea();

    if (unsubWatchlist) {
      unsubWatchlist();
      unsubWatchlist = null;
    }
    if (unsubPresets) {
      unsubPresets();
      unsubPresets = null;
    }

    if (!user) {
      state.watchlists.clear();
      state.presets = [];
      if (state.requireAuth) {
        state.stocks = [];
        state.filtered = [];
        state.selectedSymbol = null;
        renderKpis();
        setAuthGate({
          visible: true,
          message: "Sign in with your authorized Google account to access this dashboard.",
        });
      }
      renderUserPresets();
      applyFiltersAndRender();
      renderDetail();
      return;
    }

    if (state.requireAuth) {
      setAuthGate({ visible: true, message: "Verifying access..." });
      const ok = await loadStocks();
      if (!ok) return;
      setAuthGate({ visible: false });
      schedulePartialStocksRefresh(0);
    }

    const wlQuery = query(collection(db, "watchlists"), where("ownerId", "==", user.uid));
    unsubWatchlist = onSnapshot(
      wlQuery,
      (snap) => {
        state.watchlists.clear();
        snap.forEach((docSnap) => {
          const data = docSnap.data();
          if (data?.symbol) {
            state.watchlists.set(data.symbol, { id: docSnap.id, ...data });
          }
        });
        els.kpiWatchlist.textContent = String(state.watchlists.size);
        applyFiltersAndRender();
        renderDetail();
      },
      (err) => handleFirestoreError(err, OperationType.LIST, "watchlists"),
    );

    const presetQuery = query(collection(db, "screenerPresets"), where("ownerId", "==", user.uid));
    unsubPresets = onSnapshot(
      presetQuery,
      (snap) => {
        state.presets = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
        renderUserPresets();
      },
      (err) => handleFirestoreError(err, OperationType.LIST, "screenerPresets"),
    );
  });
}

// ── Stock Loading (Whole-Market OpenAPI Catalog + Stored Fundamentals via /api/stocks) ──
async function loadStocks() {
  try {
    const resp = await authedFetch("/api/stocks");
    if (resp.status === 401 && state.requireAuth) {
      setAuthGate({
        visible: true,
        message: "Sign in with your authorized Google account to access this dashboard.",
      });
      return false;
    }
    if (resp.status === 403 && state.requireAuth) {
      const signedInEmail = auth?.currentUser?.email || "This account";
      setAuthGate({
        visible: true,
        showSignOut: true,
        message: `Access denied for ${signedInEmail}.`,
        error: "This account is not authorized to view this dashboard. Sign out and try an authorized Google account.",
      });
      return false;
    }
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    const json = await resp.json();
    const prevFullBySym = new Map(
      state.stocks.filter((s) => s && !s._summary).map((s) => [s.symbol, s]),
    );
    const loaded = (json.stocks || []).map((summary) => {
      const prev = prevFullBySym.get(summary.symbol);
      if (prev && prev.updatedAt === summary.updatedAt && prev.latestTradeDate === summary.latestTradeDate) {
        return prev;
      }
      return summary;
    });
    state.stocks = loaded;

    if (!state.selectedSymbol && state.stocks.length) {
      const tsmc = state.stocks.find((s) => s.symbol === "2330");
      state.selectedSymbol = tsmc ? tsmc.symbol : state.stocks[0].symbol;
    }
    renderKpis();
    applyFiltersAndRender();
    renderDetail();
    return true;
  } catch (err) {
    showBanner(`Unable to load market data: ${err?.message || err}`, "error");
    return false;
  }
}

// ── Smart Filtering & Sorting ────────────────────────────────────────────────
const MARKET_TWSE = "\u4e0a\u5e02";
const MARKET_TPEX = "\u4e0a\u6ac3";
const PRESET_EXTRAS_STORAGE_KEY = "stockcat.presetRules";

const FILTER_METRICS = {
  roe: {
    label: "ROE%",
    unit: "%",
    defaultOp: ">=",
    aliases: ["roe"],
    step: "0.5",
    suggestions: () => [10, 15, 20, 30],
  },
  roicPct: {
    label: "ROIC%",
    unit: "%",
    defaultOp: ">=",
    aliases: ["roic"],
    step: "0.5",
    suggestions: () => [8, 12, 15, 20],
  },
  roa: {
    label: "ROA%",
    unit: "%",
    defaultOp: ">=",
    aliases: ["roa"],
    step: "0.5",
    suggestions: () => [5, 10, 15, 20],
  },
  ros: {
    label: "ROS%",
    unit: "%",
    defaultOp: ">=",
    aliases: ["ros", "nm", "margin"],
    step: "1",
    suggestions: () => [10, 20, 30, 40],
  },
  ato: {
    label: "ATO%",
    unit: "%",
    defaultOp: ">=",
    aliases: ["ato"],
    step: "1",
    suggestions: () => [40, 60, 80, 100],
  },
  em: {
    label: "EM",
    unit: "",
    defaultOp: "<=",
    aliases: ["em"],
    step: "0.1",
    suggestions: () => [1.5, 2, 2.5, 3],
  },
  revenueYoyPct: {
    label: "Rev YoY%",
    unit: "%",
    defaultOp: ">=",
    aliases: ["rev", "yoy", "revyoy"],
    step: "1",
    suggestions: () => [0, 10, 20, 30],
  },
  debtRatioPct: {
    label: "Debt%",
    unit: "%",
    defaultOp: "<=",
    aliases: ["debt"],
    step: "5",
    suggestions: () => [30, 50, 60, 70],
  },
  currentRatioPct: {
    label: "Curr%",
    unit: "%",
    defaultOp: ">=",
    aliases: ["curr", "current", "currentratio"],
    step: "10",
    suggestions: () => [100, 150, 200, 300],
  },
  quickRatioPct: {
    label: "Quick%",
    unit: "%",
    defaultOp: ">=",
    aliases: ["quick", "quickratio"],
    step: "10",
    suggestions: () => [100, 150, 200, 300],
  },
  freeCashFlowBn: {
    label: "FCF",
    unit: "",
    defaultOp: ">=",
    aliases: ["fcf", "freecashflow"],
    step: "1",
    suggestions: () => [0, 5, 10, 50],
  },
  expRoeHighPct: {
    label: "ExpROE H%",
    unit: "%",
    defaultOp: ">=",
    aliases: ["exproeh", "exproehigh"],
    step: "0.5",
    suggestions: () => [3, 5, 8, 10],
  },
  expRoeLowPct: {
    label: "ExpROE L%",
    unit: "%",
    defaultOp: ">=",
    aliases: ["exproel", "exproelow"],
    step: "0.5",
    suggestions: () => [5, 8, 10, 15],
  },
  peRatio: {
    label: "P/E",
    unit: "",
    defaultOp: "<=",
    aliases: ["pe"],
    step: "0.5",
    suggestions: () => [12, 16, 20, 25],
  },
  pbRatio: {
    label: "P/B",
    unit: "",
    defaultOp: "<=",
    aliases: ["pb"],
    step: "0.1",
    suggestions: () => [1.5, 2, 3, 5],
  },
  dividendYieldPct: {
    label: "Yield%",
    unit: "%",
    defaultOp: ">=",
    aliases: ["yield", "div"],
    step: "0.5",
    suggestions: () => [3, 3.5, 5, 6],
  },
  closePrice: {
    label: "Close",
    unit: "",
    defaultOp: "<=",
    aliases: ["close", "price"],
    step: "10",
    suggestions: () => [50, 100, 300, 500],
  },
};

const ALIAS_TO_METRIC = new Map();
for (const [field, def] of Object.entries(FILTER_METRICS)) {
  ALIAS_TO_METRIC.set(field.toLowerCase(), field);
  for (const a of def.aliases) ALIAS_TO_METRIC.set(a.toLowerCase(), field);
}

const OP_SYMBOLS = { ">=": "≥", "<=": "≤", ">": ">", "<": "<", "=": "=" };

const TW50_SYMBOLS = [
  "1216", "1301", "1303", "2059", "2301", "2303", "2308", "2317", "2327", "2330",
  "2344", "2345", "2357", "2360", "2368", "2382", "2383", "2395", "2408", "2412",
  "2454", "2603", "2880", "2881", "2882", "2883", "2884", "2885", "2886", "2887",
  "2890", "2891", "2892", "3008", "3017", "3037", "3045", "3231", "3443", "3653",
  "3665", "3711", "4904", "4958", "5880", "6446", "6505", "6669", "7769", "8046",
];
const TW50_SET = new Set(TW50_SYMBOLS);

function formatRuleLabel(rule) {
  if (rule.field === "symbolSet") {
    return rule.label || `${rule.values?.length || 0} stocks`;
  }
  const def = FILTER_METRICS[rule.field];
  const name = def ? def.label : rule.field;
  const unit = def ? def.unit : "";
  const op = OP_SYMBOLS[rule.op] || rule.op;
  if (rule.valueField) {
    const targetDef = FILTER_METRICS[rule.valueField];
    const targetName = targetDef ? targetDef.label : rule.valueField;
    return `${name} ${op} ${targetName}`;
  }
  return `${name} ${op} ${rule.value}${unit}`;
}

function parseSmartQuery(rawText) {
  const normalized = String(rawText || "")
    .replace(/≥/g, ">=")
    .replace(/≤/g, "<=")
    .replace(/\s*(>=|<=|>|<|=)\s*/g, "$1")
    .trim();
  if (!normalized) return { rules: [], textTerms: [], market: null };

  const tokens = normalized.split(/\s+/).filter(Boolean);
  const rules = [];
  const textTerms = [];
  let market = null;

  for (const tok of tokens) {
    const lower = tok.toLowerCase();
    if (lower === "mkt:twse" || lower === "market:twse" || tok === `mkt:${MARKET_TWSE}`) {
      market = MARKET_TWSE;
      continue;
    }
    if (lower === "mkt:tpex" || lower === "market:tpex" || tok === `mkt:${MARKET_TPEX}`) {
      market = MARKET_TPEX;
      continue;
    }
    if (lower === "mkt:all" || lower === "market:all") {
      market = "all";
      continue;
    }
    const m = tok.match(/^([a-zA-Z_%]+)(>=|<=|>|<|=)(-?\d+(?:\.\d+)?)%?$/);
    if (m) {
      const key = m[1].replace(/[%_]/g, "").toLowerCase();
      const field = ALIAS_TO_METRIC.get(key);
      const val = Number(m[3]);
      if (field && Number.isFinite(val)) {
        rules.push({ field, op: m[2], value: val });
        continue;
      }
    }
    textTerms.push(lower);
  }
  return { rules, textTerms, market };
}

function saveExtraPresetRules(presetId, rules) {
  try {
    const raw = window.localStorage.getItem(PRESET_EXTRAS_STORAGE_KEY);
    const map = raw ? JSON.parse(raw) : {};
    map[presetId] = rules;
    window.localStorage.setItem(PRESET_EXTRAS_STORAGE_KEY, JSON.stringify(map));
  } catch {
    // Ignore storage errors
  }
}

function loadExtraPresetRules(presetId) {
  try {
    const raw = window.localStorage.getItem(PRESET_EXTRAS_STORAGE_KEY);
    if (!raw) return null;
    const map = JSON.parse(raw);
    return Array.isArray(map?.[presetId]) ? map[presetId] : null;
  } catch {
    return null;
  }
}

function upsertFilterRule(rule) {
  const idx = state.filterRules.findIndex((r) => r.field === rule.field && r.op === rule.op);
  if (idx >= 0) {
    state.filterRules[idx] = { ...rule };
  } else {
    state.filterRules.push({ ...rule });
  }
}

function setMarketFilter(market) {
  const normalized = [MARKET_TWSE, MARKET_TPEX].includes(market) ? market : "all";
  state.filterMarket = normalized;
  if (els.marketSeg) {
    els.marketSeg.querySelectorAll(".seg-btn").forEach((btn) => {
      btn.classList.toggle("active", btn.dataset.market === normalized);
    });
  }
}

function getAllEffectiveRules() {
  const parsed = parseSmartQuery(els.smartFilterInput?.value || "");
  return {
    pinned: state.filterRules,
    live: parsed.rules,
    combined: [...state.filterRules, ...parsed.rules],
    textTerms: parsed.textTerms,
    liveMarket: parsed.market,
  };
}

function getCurrentFilters() {
  const { combined, liveMarket } = getAllEffectiveRules();
  const f = {
    market: liveMarket || state.filterMarket || "all",
    maxPe: null,
    maxPb: null,
    minYield: null,
    minRoe: null,
    minRevYoy: null,
    maxDebt: null,
    rules: combined.map((r) => ({ ...r })),
  };
  for (const r of combined) {
    if (r.field === "peRatio" && (r.op === "<=" || r.op === "<")) f.maxPe = r.value;
    if (r.field === "pbRatio" && (r.op === "<=" || r.op === "<")) f.maxPb = r.value;
    if (r.field === "dividendYieldPct" && (r.op === ">=" || r.op === ">")) f.minYield = r.value;
    if (r.field === "roe" && (r.op === ">=" || r.op === ">")) f.minRoe = r.value;
    if (r.field === "revenueYoyPct" && (r.op === ">=" || r.op === ">")) f.minRevYoy = r.value;
    if (r.field === "debtRatioPct" && (r.op === "<=" || r.op === "<")) f.maxDebt = r.value;
  }
  return f;
}

function setFilters(f) {
  setMarketFilter(f.market ?? "all");
  state.filterRules = [];
  if (els.smartFilterInput) els.smartFilterInput.value = "";

  const extraRules = Array.isArray(f.rules) && f.rules.length
    ? f.rules
    : (f.id ? loadExtraPresetRules(f.id) : null);

  if (Array.isArray(extraRules) && extraRules.length) {
    for (const r of extraRules) {
      if (r.field === "symbolSet" && Array.isArray(r.values)) {
        upsertFilterRule({ field: "symbolSet", op: "in", values: r.values, label: r.label });
        continue;
      }
      if (!FILTER_METRICS[r.field]) continue;
      const op = r.op || FILTER_METRICS[r.field].defaultOp;
      if (r.valueField && FILTER_METRICS[r.valueField]) {
        upsertFilterRule({ field: r.field, op, valueField: r.valueField });
      } else if (Number.isFinite(Number(r.value))) {
        upsertFilterRule({ field: r.field, op, value: Number(r.value) });
      }
    }
  } else {
    if (f.maxPe !== undefined && f.maxPe !== null) upsertFilterRule({ field: "peRatio", op: "<=", value: Number(f.maxPe) });
    if (f.maxPb !== undefined && f.maxPb !== null) upsertFilterRule({ field: "pbRatio", op: "<=", value: Number(f.maxPb) });
    if (f.minYield !== undefined && f.minYield !== null) upsertFilterRule({ field: "dividendYieldPct", op: ">=", value: Number(f.minYield) });
    if (f.minRoe !== undefined && f.minRoe !== null) upsertFilterRule({ field: "roe", op: ">=", value: Number(f.minRoe) });
    if (f.minRevYoy !== undefined && f.minRevYoy !== null) upsertFilterRule({ field: "revenueYoyPct", op: ">=", value: Number(f.minRevYoy) });
    if (f.maxDebt !== undefined && f.maxDebt !== null) upsertFilterRule({ field: "debtRatioPct", op: "<=", value: Number(f.maxDebt) });
  }
  applyFiltersAndRender();
}

function getActiveDupontPeriod(stock) {
  const dupontData = stock?.dupont || { quarterly: [], yearly: [] };
  if (state.dupontPeriod === "yearly" && dupontData.yearly?.length) return "yearly";
  if (dupontData.quarterly?.length) return "quarterly";
  if (dupontData.yearly?.length) return "yearly";
  return state.dupontPeriod;
}

function annualizeWindowMetric(series, endIdx, field) {
  const startIdx = Math.max(0, endIdx - 3);
  const recent = series
    .slice(startIdx, endIdx + 1)
    .map((r) => Number(r?.[field]))
    .filter((v) => Number.isFinite(v));
  if (!recent.length) return null;
  const sum = recent.reduce((acc, v) => acc + v, 0);
  const annualized = recent.length === 4 ? sum : (sum / recent.length) * 4;
  return Number(annualized.toFixed(2));
}

function getEffectiveDupontSeries(stock) {
  const dupontData = stock?.dupont || { quarterly: [], yearly: [] };
  const period = getActiveDupontPeriod(stock);
  const rawSeries = dupontData[period] || [];
  if (period !== "quarterly") return rawSeries;
  return rawSeries.map((row, idx) => ({
    ...row,
    roe: annualizeWindowMetric(rawSeries, idx, "roe") ?? row.roe,
    roa: annualizeWindowMetric(rawSeries, idx, "roa") ?? row.roa,
    ato: annualizeWindowMetric(rawSeries, idx, "ato") ?? row.ato,
  }));
}

function getLatestDupont(stock) {
  const series = getEffectiveDupontSeries(stock);
  return series.length ? series[series.length - 1] : null;
}

function getStockMetricValue(stock, field) {
  if (field === "roe") {
    const d = getLatestDupont(stock);
    return d?.roe ?? stock.roePct ?? null;
  }
  if (field === "roicPct") {
    if (stock.roicPct !== undefined && stock.roicPct !== null) return stock.roicPct;
    const list = stock.roicSeries;
    if (Array.isArray(list) && list.length) {
      const last = list[list.length - 1];
      return last?.ttmRoicPct ?? last?.roicPct ?? null;
    }
    return null;
  }
  if (field === "roa") return getLatestDupont(stock)?.roa ?? null;
  if (field === "ros") {
    const d = getLatestDupont(stock);
    return d?.ros ?? stock.netMarginPct ?? null;
  }
  if (field === "ato") return getLatestDupont(stock)?.ato ?? null;
  if (field === "em") return getLatestDupont(stock)?.equity_multiplier ?? null;
  if (field === "currentRatioPct") {
    if (stock.currentRatioPct !== undefined && stock.currentRatioPct !== null) return stock.currentRatioPct;
    const list = stock.liquidityRatios;
    return Array.isArray(list) && list.length ? list[list.length - 1]?.currentRatioPct ?? null : null;
  }
  if (field === "quickRatioPct") {
    if (stock.quickRatioPct !== undefined && stock.quickRatioPct !== null) return stock.quickRatioPct;
    const list = stock.liquidityRatios;
    return Array.isArray(list) && list.length ? list[list.length - 1]?.quickRatioPct ?? null : null;
  }
  if (field === "freeCashFlowBn") {
    if (stock.freeCashFlowBn !== undefined && stock.freeCashFlowBn !== null) return stock.freeCashFlowBn;
    const list = stock.cashFlowSeries;
    return Array.isArray(list) && list.length ? list[list.length - 1]?.freeCashFlowBn ?? null : null;
  }
  if (field === "expRoeHighPct") {
    if (stock.expRoeHighPct !== undefined && stock.expRoeHighPct !== null) return stock.expRoeHighPct;
    return stock.expectedPriceRange?.avgHighExpectedRoePct ?? null;
  }
  if (field === "expRoeLowPct") {
    if (stock.expRoeLowPct !== undefined && stock.expRoeLowPct !== null) return stock.expRoeLowPct;
    return stock.expectedPriceRange?.avgLowExpectedRoePct ?? null;
  }
  return stock[field];
}

function matchesRule(stock, rule) {
  if (rule.field === "symbolSet") {
    if (rule.label === "0050 (50)") return TW50_SET.has(stock.symbol);
    return Array.isArray(rule.values) && rule.values.includes(stock.symbol);
  }
  const val = getStockMetricValue(stock, rule.field);
  if (val === null || val === undefined || Number.isNaN(Number(val))) return false;
  const num = Number(val);
  if ((rule.field === "peRatio" || rule.field === "pbRatio") && (rule.op === "<=" || rule.op === "<") && num <= 0) {
    return false;
  }
  let target = rule.value;
  if (rule.valueField) {
    const targetRaw = getStockMetricValue(stock, rule.valueField);
    if (targetRaw === null || targetRaw === undefined || Number.isNaN(Number(targetRaw))) return false;
    target = Number(targetRaw);
  }
  if (rule.op === ">=") return num >= target;
  if (rule.op === "<=") return num <= target;
  if (rule.op === ">") return num > target;
  if (rule.op === "<") return num < target;
  if (rule.op === "=") return Math.abs(num - target) < 0.005;
  return true;
}

function setFilterPopoverOpen(open) {
  if (!els.addFilterPopover || !els.addFilterBtn) return;
  const isOpen = Boolean(open);
  els.addFilterPopover.classList.toggle("hidden", !isOpen);
  els.addFilterBtn.setAttribute("aria-expanded", String(isOpen));
  if (isOpen) {
    renderFilterBuilder();
    els.filterRuleValue?.focus();
  }
}

function renderFilterBuilder() {
  if (!els.filterMetricPicker || !els.filterQuickValues) return;
  const def = FILTER_METRICS[state.builderMetric] || FILTER_METRICS.roe;

  els.filterMetricPicker.innerHTML = "";
  for (const [field, meta] of Object.entries(FILTER_METRICS)) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = `metric-pick-btn${field === state.builderMetric ? " active" : ""}`;
    btn.textContent = meta.label;
    btn.addEventListener("click", () => {
      state.builderMetric = field;
      state.builderOp = meta.defaultOp;
      if (els.filterRuleValue) els.filterRuleValue.value = "";
      renderFilterBuilder();
      els.filterRuleValue?.focus();
    });
    els.filterMetricPicker.appendChild(btn);
  }

  if (els.filterOpGroup) {
    els.filterOpGroup.querySelectorAll(".op-btn").forEach((btn) => {
      btn.classList.toggle("active", btn.dataset.op === state.builderOp);
    });
  }
  if (els.filterRuleUnit) els.filterRuleUnit.textContent = def.unit;
  if (els.filterRuleValue) els.filterRuleValue.step = def.step || "0.5";

  els.filterQuickValues.innerHTML = "";
  const lbl = document.createElement("span");
  lbl.className = "quick-val-label";
  lbl.textContent = "Quick:";
  els.filterQuickValues.appendChild(lbl);

  for (const v of def.suggestions()) {
    const qbtn = document.createElement("button");
    qbtn.type = "button";
    qbtn.className = "quick-val-btn";
    const opSym = OP_SYMBOLS[state.builderOp] || state.builderOp;
    qbtn.textContent = `${opSym} ${v}${def.unit}`;
    qbtn.addEventListener("click", () => {
      upsertFilterRule({ field: state.builderMetric, op: state.builderOp, value: v });
      setFilterPopoverOpen(false);
      applyFiltersAndRender();
    });
    els.filterQuickValues.appendChild(qbtn);
  }
}

function renderFilterPills() {
  if (!els.activeFilterPills) return;
  const { pinned, live, liveMarket } = getAllEffectiveRules();
  els.activeFilterPills.innerHTML = "";

  for (let i = 0; i < pinned.length; i += 1) {
    const rule = pinned[i];
    const pill = document.createElement("span");
    pill.className = "filter-pill";

    const bodyBtn = document.createElement("button");
    bodyBtn.type = "button";
    bodyBtn.className = "filter-pill-body";
    bodyBtn.textContent = formatRuleLabel(rule);
    bodyBtn.title = "Click to edit this filter";
    bodyBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      state.builderMetric = rule.field;
      state.builderOp = rule.op;
      if (els.filterRuleValue) els.filterRuleValue.value = String(rule.value);
      setFilterPopoverOpen(true);
    });

    const rmBtn = document.createElement("button");
    rmBtn.type = "button";
    rmBtn.className = "filter-pill-remove";
    rmBtn.textContent = "×";
    rmBtn.title = "Remove filter";
    rmBtn.addEventListener("click", () => {
      state.filterRules.splice(i, 1);
      applyFiltersAndRender();
    });

    pill.append(bodyBtn, rmBtn);
    els.activeFilterPills.appendChild(pill);
  }

  for (const rule of live) {
    const pill = document.createElement("span");
    pill.className = "filter-pill live-pill";
    pill.title = "Live rule from query bar — press Enter to pin";
    pill.textContent = `${formatRuleLabel(rule)} ↵`;
    els.activeFilterPills.appendChild(pill);
  }

  const hasPills = pinned.length > 0 || live.length > 0;
  els.activeFilterPills.classList.toggle("hidden", !hasPills);

  const hasAnyFilter =
    hasPills ||
    state.watchlistOnly ||
    state.filterMarket !== "all" ||
    Boolean(liveMarket && liveMarket !== "all") ||
    Boolean(els.smartFilterInput?.value.trim()) ||
    Boolean(els.searchInput?.value.trim());
  if (els.resetFiltersBtn) {
    els.resetFiltersBtn.classList.toggle("hidden", !hasAnyFilter);
  }
}

function applyFiltersAndRender() {
  const { combined, textTerms, liveMarket } = getAllEffectiveRules();
  const effectiveMarket = liveMarket || state.filterMarket || "all";
  const topSearch = els.searchInput.value.trim().toLowerCase();

  const matches = state.stocks.filter((s) => {
    if (state.watchlistOnly && !state.watchlists.has(s.symbol)) return false;
    if (effectiveMarket !== "all" && s.market !== effectiveMarket) return false;

    const haySym = String(s.symbol).toLowerCase();
    const hayName = String(s.name || "").toLowerCase();
    if (topSearch && !haySym.includes(topSearch) && !hayName.includes(topSearch)) {
      return false;
    }
    for (const term of textTerms) {
      if (!haySym.includes(term) && !hayName.includes(term)) return false;
    }
    for (const rule of combined) {
      if (!matchesRule(s, rule)) return false;
    }
    return true;
  });

  const sortField = state.sortField || "roe";
  const desc = (state.sortDir || "desc") === "desc";
  matches.sort((a, b) => {
    if (sortField === "watchlist") {
      const wa = state.watchlists.has(a.symbol) ? 1 : 0;
      const wb = state.watchlists.has(b.symbol) ? 1 : 0;
      if (wa !== wb) return desc ? wb - wa : wa - wb;
      return String(a.symbol).localeCompare(String(b.symbol));
    }
    if (sortField === "symbol") {
      return desc ? String(b.symbol).localeCompare(String(a.symbol)) : String(a.symbol).localeCompare(String(b.symbol));
    }
    if (sortField === "name") {
      const na = String(a.name || a.symbol || "");
      const nb = String(b.name || b.symbol || "");
      return desc ? nb.localeCompare(na, "zh-Hant") : na.localeCompare(nb, "zh-Hant");
    }
    const va = getStockMetricValue(a, sortField);
    const vb = getStockMetricValue(b, sortField);
    const aNull = va === null || va === undefined;
    const bNull = vb === null || vb === undefined;
    if (aNull && bNull) return 0;
    if (aNull) return 1;
    if (bNull) return -1;
    return desc ? Number(vb) - Number(va) : Number(va) - Number(vb);
  });

  state.filtered = matches;
  state.renderLimit = 150;
  renderFilterPills();
  updateSortHeaders();
  renderTable();
}

function updateSortHeaders() {
  document.querySelectorAll(".stock-table th.sortable").forEach((th) => {
    const field = th.dataset.sortField;
    const isActive = field === state.sortField;
    th.classList.toggle("sort-active", isActive);
    th.setAttribute("aria-sort", isActive ? (state.sortDir === "asc" ? "ascending" : "descending") : "none");
    const ind = th.querySelector(".sort-ind");
    if (ind) {
      ind.textContent = isActive ? (state.sortDir === "asc" ? "▲" : "▼") : "⇅";
    }
  });
}

function renderKpis() {
  els.kpiCount.textContent = String(state.stocks.length);
  els.kpiWatchlist.textContent = String(state.watchlists.size);

  const latestUpdate = state.stocks
    .map((s) => s.latestTradeDate)
    .filter(Boolean)
    .sort()
    .pop();
  els.lastUpdatedLabel.textContent = latestUpdate ? `Latest data: ${latestUpdate}` : "";
}

function renderCompactList() {
  if (!els.compactStockList) return;
  els.compactStockList.innerHTML = "";
  if (!state.filtered.length) {
    const li = document.createElement("li");
    li.className = "muted-text";
    li.style.padding = "8px";
    li.style.textAlign = "center";
    li.textContent = "No match";
    els.compactStockList.appendChild(li);
    return;
  }

  const limit = state.renderLimit || 150;
  const visible = state.filtered.slice(0, limit);
  for (const s of visible) {
    const li = document.createElement("li");
    const btn = document.createElement("button");
    btn.type = "button";
    const isSelected = s.symbol === state.selectedSymbol;
    btn.className = `compact-stock-btn${isSelected ? " selected" : ""}`;
    btn.title = `${s.symbol} ${s.name || ""}`.trim();
    btn.setAttribute("aria-current", isSelected ? "true" : "false");

    const symSpan = document.createElement("span");
    symSpan.textContent = s.symbol;
    btn.appendChild(symSpan);

    if (state.watchlists.has(s.symbol)) {
      const star = document.createElement("span");
      star.className = "compact-star";
      star.textContent = "★";
      star.setAttribute("aria-hidden", "true");
      btn.appendChild(star);
    }

    btn.addEventListener("click", () => {
      state.selectedSymbol = s.symbol;
      renderTable();
      renderDetail();
    });
    li.appendChild(btn);
    els.compactStockList.appendChild(li);
  }

  if (state.filtered.length > visible.length) {
    const li = document.createElement("li");
    const moreBtn = document.createElement("button");
    moreBtn.type = "button";
    moreBtn.className = "compact-stock-btn muted-text";
    moreBtn.textContent = `+${Math.min(200, state.filtered.length - visible.length)} more`;
    moreBtn.title = `Showing ${visible.length} of ${state.filtered.length}`;
    moreBtn.addEventListener("click", () => {
      state.renderLimit = limit + 200;
      renderTable();
    });
    li.appendChild(moreBtn);
    els.compactStockList.appendChild(li);
  }
}

function renderTable() {
  const countText = String(state.filtered.length);
  els.resultCountBadge.textContent = countText;
  if (els.sidebarCountBadge) els.sidebarCountBadge.textContent = countText;
  renderCompactList();
  els.stocksTableBody.innerHTML = "";

  if (!state.filtered.length) {
    const tr = document.createElement("tr");
    const td = document.createElement("td");
    td.colSpan = 17;
    td.className = "empty-cell";
    td.textContent = "No stocks match your current filters.";
    tr.appendChild(td);
    els.stocksTableBody.appendChild(tr);
    return;
  }

  const limit = state.renderLimit || 150;
  const visible = state.filtered.slice(0, limit);
  for (const s of visible) {
    const tr = document.createElement("tr");
    if (s.symbol === state.selectedSymbol) tr.classList.add("selected");

    // Star & quick sync column
    const tdStar = document.createElement("td");
    const rowActions = document.createElement("div");
    rowActions.className = "row-actions";

    const starBtn = document.createElement("button");
    starBtn.type = "button";
    const isStarred = state.watchlists.has(s.symbol);
    starBtn.className = `star-btn${isStarred ? " active" : ""}`;
    starBtn.textContent = isStarred ? "★" : "☆";
    starBtn.title = isStarred ? "Remove from watchlist" : "Add to watchlist";
    starBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      toggleWatchlist(s);
    });

    const rowSyncBtn = document.createElement("button");
    rowSyncBtn.type = "button";
    rowSyncBtn.className = "row-sync-btn";
    rowSyncBtn.textContent = "↻";
    rowSyncBtn.title = `Sync live data for ${s.symbol}`;
    rowSyncBtn.setAttribute("aria-label", `Sync ${s.symbol}`);
    rowSyncBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      triggerSync({ symbol: s.symbol }, rowSyncBtn, { iconOnly: true });
    });

    rowActions.append(starBtn, rowSyncBtn);
    tdStar.appendChild(rowActions);
    tr.appendChild(tdStar);

    // Symbol
    const tdSym = document.createElement("td");
    const codeSpan = document.createElement("span");
    codeSpan.className = "sym-code";
    codeSpan.textContent = s.symbol;
    const mktSpan = document.createElement("span");
    mktSpan.className = "mkt-tag";
    mktSpan.textContent = s.market || "";
    tdSym.append(codeSpan, mktSpan);
    tr.appendChild(tdSym);

    // Name
    const tdName = document.createElement("td");
    tdName.textContent = s.name || s.symbol;
    tr.appendChild(tdName);

    const revYoy = s.revenueYoyPct;
    const revYoyWarn = revYoy !== null && revYoy !== undefined && Number.isFinite(Number(revYoy)) && Number(revYoy) < 0;
    const debtVal = s.debtRatioPct;
    const debtWarn = debtVal !== null && debtVal !== undefined && Number.isFinite(Number(debtVal)) && Number(debtVal) > 50;
    const currVal = getStockMetricValue(s, "currentRatioPct");
    const currWarn = currVal !== null && currVal !== undefined && Number.isFinite(Number(currVal)) && Number(currVal) < 200;
    const quickVal = getStockMetricValue(s, "quickRatioPct");
    const quickWarn = quickVal !== null && quickVal !== undefined && Number.isFinite(Number(quickVal)) && Number(quickVal) < 100;
    const fcfVal = getStockMetricValue(s, "freeCashFlowBn");
    const fcfWarn = fcfVal !== null && fcfVal !== undefined && Number.isFinite(Number(fcfVal)) && Number(fcfVal) < 0;
    const roicVal = getStockMetricValue(s, "roicPct");
    const roicApprox = Boolean(s.roicIsApprox) && roicVal !== null && roicVal !== undefined;
    const roicWarn = isNumWarn(roicVal, (v) => v < 0);
    const roicText = roicApprox ? `~${fmtNum(roicVal, "%")}` : fmtNum(roicVal, "%");
    const roicTitle = [
      roicWarn ? "Negative ROIC (< 0%)" : "",
      roicApprox ? "Bulk OpenAPI estimate (excludes cash & short-term debt). Click or Sync for exact FinMind ROIC." : "",
    ].filter(Boolean).join(" · ");

    const cells = [
      { text: fmtNum(s.closePrice), cls: `num ${signClass(s.spread)}` },
      { text: roicText, cls: `num${roicWarn ? " cell-warning" : ""}`, title: roicTitle },
      { text: fmtNum(getStockMetricValue(s, "roe"), "%"), cls: "num" },
      { text: fmtNum(getStockMetricValue(s, "roa"), "%"), cls: "num" },
      { text: fmtNum(getStockMetricValue(s, "ros"), "%"), cls: "num" },
      { text: fmtNum(getStockMetricValue(s, "ato"), "%"), cls: "num" },
      { text: fmtNum(getStockMetricValue(s, "em")), cls: "num" },
      { text: fmtNum(debtVal, "%"), cls: `num${debtWarn ? " cell-warning" : ""}`, title: debtWarn ? "High debt ratio (> 50%)" : "" },
      { text: fmtNum(currVal, "%"), cls: `num${currWarn ? " cell-warning" : ""}`, title: currWarn ? "Low current ratio (< 200%)" : "" },
      { text: fmtNum(quickVal, "%"), cls: `num${quickWarn ? " cell-warning" : ""}`, title: quickWarn ? "Low quick ratio (< 100%)" : "" },
      { text: fmtNum(fcfVal), cls: `num${fcfWarn ? " cell-warning" : ""}`, title: fcfWarn ? "Negative free cash flow (< 0)" : "" },
      { text: fmtNum(getStockMetricValue(s, "expRoeHighPct"), "%"), cls: "num" },
      { text: fmtNum(getStockMetricValue(s, "expRoeLowPct"), "%"), cls: "num" },
      { text: fmtSigned(revYoy, "%"), cls: `num${revYoyWarn ? " cell-warning" : ""}`, title: revYoyWarn ? "Negative revenue YoY (< 0%)" : "" },
    ];
    for (const c of cells) {
      const td = document.createElement("td");
      td.className = c.cls;
      td.textContent = c.text;
      if (c.title) td.title = c.title;
      tr.appendChild(td);
    }

    tr.addEventListener("click", () => {
      state.selectedSymbol = s.symbol;
      renderTable();
      renderDetail();
      if (!state.sidebarPinned && state.sidebarExpanded) {
        setSidebarExpanded(false);
      }
    });
    els.stocksTableBody.appendChild(tr);
  }

  if (state.filtered.length > visible.length) {
    const tr = document.createElement("tr");
    const td = document.createElement("td");
    td.colSpan = 17;
    td.style.textAlign = "center";
    td.style.padding = "10px";
    const moreBtn = document.createElement("button");
    moreBtn.type = "button";
    moreBtn.className = "btn btn-secondary btn-sm";
    moreBtn.textContent = `Show more (${visible.length} of ${state.filtered.length})`;
    moreBtn.addEventListener("click", () => {
      state.renderLimit = limit + 200;
      renderTable();
    });
    td.appendChild(moreBtn);
    tr.appendChild(td);
    els.stocksTableBody.appendChild(tr);
  }
}

function applyTileWarning(valueEl, isWarning, titleText) {
  const tile = valueEl?.closest(".tile");
  if (!tile) return;
  tile.classList.toggle("tile-warning", isWarning);
  if (isWarning) {
    tile.title = titleText;
  } else {
    tile.removeAttribute("title");
  }
}

function isNumWarn(value, predicate) {
  return value !== null && value !== undefined && Number.isFinite(Number(value)) && predicate(Number(value));
}

function renderMetricTiles(stock) {
  if (!stock) return;
  const dupont = getLatestDupont(stock);
  els.tileRoe.textContent = fmtNum(getStockMetricValue(stock, "roe"), "%");
  if (els.tileRoic) {
    const roicVal = getStockMetricValue(stock, "roicPct");
    const roicApprox = Boolean(stock.roicIsApprox) && roicVal !== null && roicVal !== undefined;
    const roicWarn = isNumWarn(roicVal, (v) => v < 0);
    els.tileRoic.textContent = roicApprox ? `~${fmtNum(roicVal, "%")}` : fmtNum(roicVal, "%");
    const roicTip = [
      roicWarn ? "Negative ROIC (< 0%)" : "",
      roicApprox ? "Bulk OpenAPI estimate (excludes cash & short-term debt). Sync for exact FinMind ROIC." : "",
    ].filter(Boolean).join(" · ");
    applyTileWarning(els.tileRoic, roicWarn, roicTip || "Negative ROIC (< 0%)");
    if (!roicWarn && roicApprox) {
      els.tileRoic.closest(".tile")?.setAttribute("title", roicTip);
    }
  }
  els.tileRoa.textContent = fmtNum(getStockMetricValue(stock, "roa"), "%");
  els.tileRos.textContent = fmtNum(getStockMetricValue(stock, "ros"), "%");
  els.tileAto.textContent = fmtNum(getStockMetricValue(stock, "ato"), "%");
  els.tileEm.textContent = fmtNum(getStockMetricValue(stock, "em"));

  const revYoy = stock.revenueYoyPct;
  els.tileRevYoy.textContent = fmtSigned(revYoy, "%");
  els.tileRevYoy.className = "";
  applyTileWarning(els.tileRevYoy, isNumWarn(revYoy, (v) => v < 0), "Negative revenue YoY (< 0%)");

  const debtVal = stock.debtRatioPct;
  els.tileDebt.textContent = fmtNum(debtVal, "%");
  applyTileWarning(els.tileDebt, isNumWarn(debtVal, (v) => v > 50), "High debt ratio (> 50%)");

  const currVal = getStockMetricValue(stock, "currentRatioPct");
  if (els.tileCurr) {
    els.tileCurr.textContent = fmtNum(currVal, "%");
    applyTileWarning(els.tileCurr, isNumWarn(currVal, (v) => v < 200), "Low current ratio (< 200%)");
  }

  const quickVal = getStockMetricValue(stock, "quickRatioPct");
  if (els.tileQuick) {
    els.tileQuick.textContent = fmtNum(quickVal, "%");
    applyTileWarning(els.tileQuick, isNumWarn(quickVal, (v) => v < 100), "Low quick ratio (< 100%)");
  }

  if (els.tileFcf) {
    const fcfVal = getStockMetricValue(stock, "freeCashFlowBn");
    els.tileFcf.textContent = fmtNum(fcfVal);
    els.tileFcf.className = "";
    applyTileWarning(els.tileFcf, isNumWarn(fcfVal, (v) => v < 0), "Negative free cash flow (< 0)");
  }
  if (els.tileExpRoeH) els.tileExpRoeH.textContent = fmtNum(getStockMetricValue(stock, "expRoeHighPct"), "%");
  if (els.tileExpRoeL) els.tileExpRoeL.textContent = fmtNum(getStockMetricValue(stock, "expRoeLowPct"), "%");

  const periodLabel = state.dupontPeriod === "yearly" ? "Yearly" : "Quarterly";
  const periodDate = dupont?.date || "";
  els.tileDupontPeriod.textContent = periodDate ? `${periodDate} (${periodLabel})` : periodLabel;
}

// ── Stock Detail & Chart.js ──────────────────────────────────────────────────
function renderDetail() {
  const stock = state.stocks.find((s) => s.symbol === state.selectedSymbol);
  if (!stock) {
    els.detailEmpty.classList.remove("hidden");
    els.detailContent.classList.add("hidden");
    return;
  }
  els.detailEmpty.classList.add("hidden");
  els.detailContent.classList.remove("hidden");

  els.detailSymbol.textContent = stock.symbol;
  els.detailName.textContent = stock.name || stock.symbol;
  els.detailMeta.textContent = `${stock.market || "—"} · ${stock.industry || "—"}`;
  els.detailTradeDate.textContent = `Latest trading date: ${stock.latestTradeDate || "—"}`;
  els.detailClose.textContent = fmtNum(stock.closePrice);
  els.detailClose.className = `detail-price ${signClass(stock.spread)}`;
  els.detailSpread.textContent = stock.spread !== null && stock.spread !== undefined
    ? `${fmtSigned(stock.spread)} TWD (daily)`
    : "—";
  els.detailSpread.className = `detail-spread ${signClass(stock.spread)}`;

  els.detailLow52.textContent = fmtNum(stock.low52w);
  els.detailHigh52.textContent = fmtNum(stock.high52w);
  els.detailRet1m.textContent = fmtSigned(stock.return1mPct, "%");
  els.detailRet1m.className = signClass(stock.return1mPct);
  els.detailRet3m.textContent = fmtSigned(stock.return3mPct, "%");
  els.detailRet3m.className = signClass(stock.return3mPct);

  let posPct = 50;
  if (stock.high52w && stock.low52w && stock.high52w > stock.low52w && stock.closePrice) {
    posPct = Math.max(0, Math.min(100, ((stock.closePrice - stock.low52w) / (stock.high52w - stock.low52w)) * 100));
  }
  els.detailRangeFill.style.width = `${posPct}%`;
  els.detailRangeMarker.style.left = `${posPct}%`;

  renderMetricTiles(stock);

  // Header Watchlist button state
  const inWatchlist = state.watchlists.has(stock.symbol);
  if (els.detailWatchlistBtn) {
    els.detailWatchlistBtn.classList.toggle("active", inWatchlist);
    els.detailWatchlistBtn.textContent = inWatchlist ? "★ Watchlisted" : "☆ Add Watchlist";
    els.detailWatchlistBtn.title = inWatchlist
      ? "Remove this stock from your watchlist"
      : "Add this stock to your watchlist";
  }

  renderChart(stock);
  loadFinancialReports(stock.symbol);
  if (stock._summary) {
    ensureStockDetail(stock);
  } else {
    scheduleAutoHydrate(stock);
  }
}

const reportsCache = new Map();
let activeReportsKey = "";

function formatReportSize(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return "";
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${Math.round(bytes / 1024)} KB`;
}

function renderReportsList(reports, symbol) {
  if (!els.reportsList) return;
  els.reportsList.innerHTML = "";
  if (!Array.isArray(reports) || !reports.length) {
    const p = document.createElement("p");
    p.className = "muted-text reports-status";
    p.textContent = `No PDF financial reports found for ${symbol}.`;
    els.reportsList.appendChild(p);
    return;
  }

  const byYear = new Map();
  for (const r of reports) {
    const yr = r.year || String(r.periodLabel || "").slice(0, 4) || "Other";
    if (!byYear.has(yr)) byYear.set(yr, []);
    byYear.get(yr).push(r);
  }

  const sortedYears = [...byYear.keys()].sort((a, b) => Number(b) - Number(a));
  for (const yr of sortedYears) {
    const row = document.createElement("div");
    row.className = "report-year-row";

    const label = document.createElement("span");
    label.className = "report-year-label";
    label.textContent = String(yr);
    row.appendChild(label);

    const linksWrap = document.createElement("div");
    linksWrap.className = "report-q-links";

    const items = byYear.get(yr).sort((a, b) => (a.quarter || 0) - (b.quarter || 0));
    for (const r of items) {
      const a = document.createElement("a");
      a.className = "report-q-pill";
      a.href = r.downloadUrl;
      a.target = "_blank";
      a.rel = "noopener noreferrer";
      const sizeText = formatReportSize(r.sizeBytes);
      const qLabel = r.quarter >= 1 && r.quarter <= 4
        ? `Q${r.quarter}`
        : (r.quarter === 5 ? "Annual" : (r.periodLabel || "PDF"));
      a.textContent = qLabel;
      a.title = [
        `${r.periodLabel || `${yr} ${qLabel}`} · ${r.detail || "IFRS Consolidated"}`,
        sizeText,
        r.uploadedAt ? `Uploaded ${r.uploadedAt}` : "",
        r.filename,
      ].filter(Boolean).join(" · ");
      linksWrap.appendChild(a);
    }

    row.appendChild(linksWrap);
    els.reportsList.appendChild(row);
  }
}

async function loadFinancialReports(symbol) {
  if (!els.reportsList || !symbol) return;
  const key = `${symbol}:5y`;
  if (key === activeReportsKey && reportsCache.has(key)) return;
  activeReportsKey = key;

  if (reportsCache.has(key)) {
    renderReportsList(reportsCache.get(key), symbol);
    return;
  }

  els.reportsList.innerHTML = "";
  const loading = document.createElement("p");
  loading.className = "muted-text reports-status";
  loading.textContent = "Loading latest 5 years of PDF links...";
  els.reportsList.appendChild(loading);

  try {
    const resp = await authedFetch(`/api/stocks/${encodeURIComponent(symbol)}/reports?years=5`);
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    const json = await resp.json();
    const list = Array.isArray(json.reports) ? json.reports : [];
    reportsCache.set(key, list);
    if (activeReportsKey === key) {
      renderReportsList(list, symbol);
    }
  } catch (_err) {
    if (activeReportsKey === key) {
      els.reportsList.innerHTML = "";
      const p = document.createElement("p");
      p.className = "muted-text reports-status";
      p.textContent = "Unable to load report links from TWSE right now.";
      els.reportsList.appendChild(p);
    }
  }
}

const detailInFlight = new Set();

async function ensureStockDetail(stock) {
  if (!stock || !stock._summary || detailInFlight.has(stock.symbol)) return;
  const targetSymbol = stock.symbol;
  detailInFlight.add(targetSymbol);
  try {
    const resp = await authedFetch(`/api/stocks/${encodeURIComponent(targetSymbol)}`);
    if (!resp.ok) return;
    const json = await resp.json();
    if (json?.stock) {
      const idx = state.stocks.findIndex((s) => s.symbol === json.stock.symbol);
      if (idx >= 0) {
        state.stocks[idx] = json.stock;
      }
      if (state.selectedSymbol === json.stock.symbol) {
        renderDetail();
      }
    }
  } catch (err) {
    console.warn(`Detail fetch skipped for ${targetSymbol}:`, err);
  } finally {
    detailInFlight.delete(targetSymbol);
  }
}

let hydrateTimer = null;
const hydratingSymbols = new Set();
const attemptedHydrate = new Set();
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

function scheduleAutoHydrate(stock) {
  if (hydrateTimer) {
    clearTimeout(hydrateTimer);
    hydrateTimer = null;
  }
  if (!needsAutoHydrate(stock) || hydratingSymbols.has(stock.symbol) || attemptedHydrate.has(stock.symbol)) {
    if (els.syncCurrentBtn && !hydratingSymbols.has(state.selectedSymbol)) {
      els.syncCurrentBtn.disabled = false;
      els.syncCurrentBtn.textContent = "↻ Sync";
    }
    return;
  }

  const targetSymbol = stock.symbol;
  hydrateTimer = setTimeout(async () => {
    if (state.selectedSymbol !== targetSymbol) return;
    if (hydratingSymbols.has(targetSymbol) || attemptedHydrate.has(targetSymbol)) return;

    hydratingSymbols.add(targetSymbol);
    attemptedHydrate.add(targetSymbol);
    if (els.syncCurrentBtn && state.selectedSymbol === targetSymbol) {
      els.syncCurrentBtn.disabled = true;
      els.syncCurrentBtn.textContent = "Syncing...";
    }
    try {
      const resp = await authedFetch(`/api/stocks/${encodeURIComponent(targetSymbol)}/hydrate`, {
        method: "POST",
      });
      if (!resp.ok) return;
      const json = await resp.json();
      if (json?.stock) {
        const idx = state.stocks.findIndex((s) => s.symbol === json.stock.symbol);
        if (idx >= 0) {
          state.stocks[idx] = json.stock;
        }
        applyFiltersAndRender();
        if (state.selectedSymbol === json.stock.symbol) {
          renderDetail();
        }
      }
    } catch (err) {
      console.warn(`Auto-hydrate skipped for ${targetSymbol}:`, err);
    } finally {
      hydratingSymbols.delete(targetSymbol);
      if (els.syncCurrentBtn && state.selectedSymbol === targetSymbol) {
        els.syncCurrentBtn.disabled = false;
        els.syncCurrentBtn.textContent = "↻ Sync";
      }
    }
  }, 350);
}

function symlogEncode(value, linThresh = 10) {
  if (value === null || value === undefined || !Number.isFinite(Number(value))) return null;
  const v = Number(value);
  return Math.sign(v) * Math.log10(1 + Math.abs(v) / linThresh);
}

function symlogDecode(transformed, linThresh = 10) {
  if (transformed === null || transformed === undefined || !Number.isFinite(Number(transformed))) return null;
  const t = Number(transformed);
  return Math.sign(t) * linThresh * (Math.pow(10, Math.abs(t)) - 1);
}

const SYMLOG_NICE_TICKS = [
  -100000, -50000, -10000, -5000, -1000, -500, -200, -100, -50, -20, -10, -5,
  0,
  5, 10, 20, 50, 100, 200, 500, 1000, 5000, 10000, 50000, 100000,
];

function buildSymlogYAxis(rawValues, { linThresh = 10, position = "left", color = "#94a3b8", title = "", signed = false } = {}) {
  const nums = rawValues.filter((v) => v !== null && v !== undefined && Number.isFinite(Number(v))).map(Number);
  const rawMin = nums.length ? Math.min(0, ...nums) : -10;
  const rawMax = nums.length ? Math.max(0, ...nums) : 10;
  const tMin = symlogEncode(rawMin, linThresh);
  const tMax = symlogEncode(rawMax, linThresh);
  const pad = Math.max(0.08, (tMax - tMin) * 0.1);
  const axisMin = rawMin < 0 ? tMin - pad : 0;
  const axisMax = rawMax > 0 ? tMax + pad : 0;
  const minBound = symlogDecode(axisMin, linThresh);
  const maxBound = symlogDecode(axisMax, linThresh);
  const tickValues = SYMLOG_NICE_TICKS.filter((v) => v >= minBound && v <= maxBound).map((v) => ({
    value: symlogEncode(v, linThresh),
  }));
  const formatTick = (raw) => {
    const rounded = Math.round(raw);
    const label = Math.abs(rounded) >= 1000 ? `${rounded.toLocaleString()}%` : `${rounded}%`;
    return signed && rounded > 0 ? `+${label}` : label;
  };
  return {
    position,
    min: axisMin,
    max: axisMax,
    afterBuildTicks: (axis) => {
      if (tickValues.length >= 2) axis.ticks = tickValues;
    },
    ticks: {
      color,
      callback: (v) => {
        const raw = symlogDecode(v, linThresh);
        return raw === null ? "" : formatTick(raw);
      },
    },
    grid: { color: "rgba(148,163,184,0.1)" },
    title: { display: Boolean(title), text: title, color, font: { size: 10 } },
  };
}

function makeGuidesPlugin(guides = []) {
  return {
    id: "horizontalGuides",
    afterDatasetsDraw(chart) {
      if (!guides.length) return;
      const { ctx, chartArea, scales } = chart;
      if (!chartArea) return;
      ctx.save();
      for (const g of guides) {
        const axis = scales[g.axis || "y"];
        if (!axis) continue;
        const yPos = axis.getPixelForValue(g.value);
        if (yPos < chartArea.top - 2 || yPos > chartArea.bottom + 2) continue;
        ctx.beginPath();
        ctx.setLineDash([5, 4]);
        ctx.lineWidth = 1.2;
        ctx.strokeStyle = g.color || "rgba(148, 163, 184, 0.5)";
        ctx.moveTo(chartArea.left, yPos);
        ctx.lineTo(chartArea.right, yPos);
        ctx.stroke();
        if (g.label) {
          ctx.setLineDash([]);
          ctx.fillStyle = g.color || "#94a3b8";
          ctx.font = "600 10px system-ui, sans-serif";
          ctx.textAlign = "right";
          ctx.fillText(g.label, chartArea.right - 4, yPos - 4);
        }
      }
      ctx.restore();
    },
  };
}

function tip(label, explanation) {
  const safeTip = String(explanation).replace(/"/g, "&quot;");
  return `<abbr class="term-tip" data-tip="${safeTip}" tabindex="0">${label}</abbr>`;
}

const SERIES_EXPLANATIONS = {
  "ROE (%)": {
    short: "Net Income / Equity",
    full: "Return on Equity = Net Income / Shareholders' Equity (Net Margin × Asset Turnover × Equity Multiplier).",
  },
  "TTM ROIC (%)": {
    short: "TTM NOPAT / Avg Invested Capital",
    full: "Trailing 12-month Return on Invested Capital = sum of last 4 quarters' NOPAT / average Invested Capital (Equity + Interest-bearing Debt − Cash).",
  },
  "Quarterly Ann. ROIC (%)": {
    short: "Quarterly NOPAT × 4 / Avg IC",
    full: "Annualized quarterly Return on Invested Capital = Operating Income × (1 − effective tax rate) × 4 / average Invested Capital. Tax rate is clamped to [0%, 40%] with a 20% fallback.",
  },
  "ROA (%)": {
    short: "Net Income / Total Assets",
    full: "Return on Assets = Net Income / Total Assets (Net Margin × Asset Turnover).",
  },
  "Net Margin ROS (%)": {
    short: "Net Income / Revenue",
    full: "Return on Sales (Net Profit Margin) = Net Income / Revenue.",
  },
  "Asset Turnover ATO (%)": {
    short: "Revenue / Total Assets",
    full: "Total Asset Turnover = Revenue / Total Assets — how efficiently assets generate revenue.",
  },
  "Equity Multiplier EM (x)": {
    short: "Total Assets / Equity (leverage)",
    full: "Equity Multiplier = Total Assets / Shareholders' Equity — measures financial leverage.",
  },
  "Equity Ratio (%)": {
    short: "Equity / Total Assets",
    full: "Shareholders' Equity / Total Assets — higher indicates a stronger balance sheet.",
  },
  "Liabilities Ratio (%)": {
    short: "Liabilities / Total Assets",
    full: "Total Liabilities / Total Assets — below 50% is generally conservative.",
  },
  "Equity Multiplier (x)": {
    short: "Total Assets / Equity (leverage)",
    full: "Total Assets / Shareholders' Equity — measures financial leverage.",
  },
  "Current Ratio (%)": {
    short: "Current Assets / Current Liabilities",
    full: "Current Assets / Current Liabilities — short-term debt coverage (target ≥ 200%).",
  },
  "Quick Ratio (%)": {
    short: "(Curr. Assets − Inv. − Prepay) / Curr. Liab.",
    full: "(Current Assets − Inventory − Prepayments) / Current Liabilities — immediate liquidity (target ≥ 100%).",
  },
  "Non-op Income Ratio (%)": {
    short: "Non-op Income / |Pre-tax Income|",
    full: "Non-operating Income & Expense / |Pre-tax Income| — shows reliance on non-core earnings.",
  },
  "Long-term Investments / Assets (%)": {
    short: "Non-current Investments / Total Assets",
    full: "Non-current Financial & Equity-Method Investments / Total Assets.",
  },
  "Monthly Revenue (100M TWD)": {
    short: "Single-month revenue (100M = NT$100M)",
    full: "Single-month Operating Revenue in units of 100 Million New Taiwan Dollars (NT$100,000,000).",
  },
  "Revenue (100M TWD)": {
    short: "Single-month revenue (100M = NT$100M)",
    full: "Single-month Operating Revenue in units of 100 Million New Taiwan Dollars (NT$100,000,000).",
  },
  "MA3 (3M Avg)": {
    short: "3-month moving average revenue",
    full: "3-Month Moving Average of Monthly Revenue — tracks short-term revenue momentum.",
  },
  "MA12 (12M Avg)": {
    short: "12-month moving average revenue",
    full: "12-Month Moving Average of Monthly Revenue — tracks long-term revenue trend.",
  },
  "Acc. YoY (%)": {
    short: "YTD cumulative growth vs. last year",
    full: "Year-to-Date Accumulated Revenue Growth vs. the same Jan–current period last year.",
  },
  "Monthly YoY (%)": {
    short: "Single-month growth vs. last year",
    full: "Year-over-Year Monthly Revenue Growth vs. the same month last year.",
  },
  "YoY %": {
    short: "Single-month growth vs. last year",
    full: "Year-over-Year Monthly Revenue Growth vs. the same month last year.",
  },
  "Operating CF (100M TWD)": {
    short: "Cash generated by core operations",
    full: "Cash Flow from Operating Activities (quarterly, 100M TWD) — cash generated by core operations.",
  },
  "Investing CF (100M TWD)": {
    short: "CapEx & investment cash flow",
    full: "Cash Flow from Investing Activities (quarterly, 100M TWD) — usually negative due to CapEx.",
  },
  "Free Cash Flow (100M TWD)": {
    short: "Operating CF + Investing CF",
    full: "Free Cash Flow = Operating CF + Investing CF — cash left for dividends, buybacks, or debt reduction.",
  },
  "OpCF − Net Income (100M TWD)": {
    short: "Earnings quality (positive = cash-backed)",
    full: "Operating Cash Flow minus Net Income — positive means accounting profit is backed by real cash.",
  },
  "CCC (days)": {
    short: "DIO + DSO − DPO (lower is better)",
    full: "Cash Conversion Cycle = DIO + DSO − DPO — days cash stays tied up in working capital.",
  },
  "DIO — Inventory (days)": {
    short: "Days to sell inventory",
    full: "Days Inventory Outstanding = (Avg. Inventory / COGS) × 90 — days taken to sell inventory.",
  },
  "DSO — Receivables (days)": {
    short: "Days to collect customer payments",
    full: "Days Sales Outstanding = (Avg. Receivables / Revenue) × 90 — days taken to collect receivables.",
  },
  "DPO — Payables (days)": {
    short: "Days taken to pay suppliers",
    full: "Days Payable Outstanding = (Avg. Payables / COGS) × 90 — days taken to pay suppliers.",
  },
  "SPO (%)": {
    short: "Cash capital raised from shareholders",
    full: "Seasoned Public Offering / Cash Capital Increase — paid-in capital raised directly from shareholders in cash.",
  },
  "SPO (100M TWD)": {
    short: "Cash capital raised from shareholders",
    full: "Seasoned Public Offering / Cash Capital Increase — paid-in capital raised directly from shareholders in cash.",
  },
  "Cap. Earnings (%)": {
    short: "Reinvested profits (stock dividends)",
    full: "Capitalization of Retained Earnings — paid-in capital grown organically from reinvested profits (stock dividends).",
  },
  "Cap. Earnings (100M TWD)": {
    short: "Reinvested profits (stock dividends)",
    full: "Capitalization of Retained Earnings — paid-in capital grown organically from reinvested profits (stock dividends).",
  },
  "Cap. Reserve & Others (%)": {
    short: "Capital reserve, mergers & bonuses",
    full: "Capitalization of Capital Reserve, Mergers, Employee Bonuses & other paid-in capital sources.",
  },
  "Cap. Reserve & Others (100M TWD)": {
    short: "Capital reserve, mergers & bonuses",
    full: "Capitalization of Capital Reserve, Mergers, Employee Bonuses & other paid-in capital sources.",
  },
  "Gross Margin %": {
    short: "Gross Profit / Revenue",
    full: "Gross Profit Margin = (Revenue − COGS) / Revenue — core pricing power and production efficiency.",
  },
  "Op Margin %": {
    short: "Operating Income / Revenue",
    full: "Operating Profit Margin = Operating Income / Revenue — profitability from core operations.",
  },
  "Net Margin %": {
    short: "Net Income / Revenue",
    full: "Net Profit Margin = Net Income / Revenue — bottom-line profit kept per dollar of sales.",
  },
  "Cash Dividend": {
    short: "Annual cash payout per share (TWD)",
    full: "Annual Cash Dividend distributed per share in TWD.",
  },
  "Stock Dividend": {
    short: "Annual stock payout per share (TWD par)",
    full: "Annual Stock Dividend distributed per share (TWD par value; 1.0 = 100 bonus shares per 1,000 shares).",
  },
  "Daily Close (TWD)": {
    short: "Daily closing share price",
    full: "Daily closing share price in TWD for each trading day.",
  },
  "Inventory Index (%)": {
    short: "Inventory Growth − Revenue Growth",
    full: "Inventory Growth minus Revenue Growth (vs. prior 1–2yr same-quarter avg). ≤ 0% is healthy; > 0% warns inventory is piling up faster than sales.",
  },
  "Receivable Index (%)": {
    short: "Receivables Growth − Revenue Growth",
    full: "Receivables Growth minus Revenue Growth (vs. prior 1–2yr same-quarter avg). ≤ 0% is healthy; > 0% warns customer collections are lagging sales.",
  },
  "Gross Profit Index (%)": {
    short: "Revenue Growth − Gross Profit Growth",
    full: "Revenue Growth minus Gross Profit Growth (vs. prior 1–2yr same-quarter avg). ≤ 0% is healthy; > 0% warns of margin compression.",
  },
  "SGA Index (%)": {
    short: "Operating Expense Growth − Revenue Growth",
    full: "Operating Expense (SG&A) Growth minus Revenue Growth (vs. prior 1–2yr same-quarter avg). ≤ 0% is healthy; > 0% warns expenses are outpacing sales.",
  },
  "Payable Index (%)": {
    short: "Revenue Growth − Payables Growth",
    full: "Revenue Growth minus Payables Growth (vs. prior 1–2yr same-quarter avg). ≤ 0% is healthy; > 0% warns supplier credit terms may be tightening.",
  },
  "Yearly High–Low Range (TWD)": {
    short: "Annual trading price band",
    full: "Actual yearly Low-to-High share price trading range in TWD.",
  },
  "Yearly High (TWD)": {
    short: "Highest share price of the year",
    full: "Highest daily share price recorded during the calendar year (TWD).",
  },
  "Yearly Low (TWD)": {
    short: "Lowest share price of the year",
    full: "Lowest daily share price recorded during the calendar year (TWD).",
  },
  "High Expected ROE (%)": {
    short: "External ROE at yearly high price",
    full: "Implied External Shareholder ROE at the yearly high price = (ROE × Book Value) / Yearly High Price.",
  },
  "Low Expected ROE (%)": {
    short: "External ROE at yearly low price",
    full: "Implied External Shareholder ROE at the yearly low price = (ROE × Book Value) / Yearly Low Price.",
  },
};

function hideLegendTip() {
  if (els.chartLegendTip) els.chartLegendTip.classList.add("hidden");
}

function buildChartPlugins({ usePointStyle = false, labelFormatter = null } = {}) {
  return {
    legend: {
      labels: {
        color: "#cbd5e1",
        ...(usePointStyle ? { usePointStyle: true, boxWidth: 8 } : { boxWidth: 12 }),
        font: { size: 11 },
      },
      onHover(event, legendItem) {
        if (event?.native?.target) event.native.target.style.cursor = "help";
        const info = SERIES_EXPLANATIONS[legendItem.text];
        if (!info || !els.chartLegendTip) return;
        els.chartLegendTip.innerHTML = `<strong>${legendItem.text}</strong>${info.full}`;
        els.chartLegendTip.classList.remove("hidden");
        const wrap = els.chartLegendTip.parentElement;
        if (wrap && typeof event.x === "number" && typeof event.y === "number") {
          const maxLeft = Math.max(12, wrap.clientWidth - els.chartLegendTip.offsetWidth - 14);
          const left = Math.max(12, Math.min(maxLeft, event.x - 16));
          const top = Math.max(36, Math.min(wrap.clientHeight - 80, event.y + 18));
          els.chartLegendTip.style.left = `${left}px`;
          els.chartLegendTip.style.top = `${top}px`;
        }
      },
      onLeave(event) {
        if (event?.native?.target) event.native.target.style.cursor = "default";
        hideLegendTip();
      },
    },
    tooltip: {
      backgroundColor: "rgba(2, 6, 23, 0.95)",
      borderColor: "rgba(56, 189, 248, 0.45)",
      borderWidth: 1,
      padding: 10,
      titleColor: "#f8fafc",
      bodyColor: "#e2e8f0",
      ...(labelFormatter ? { callbacks: { label: labelFormatter } } : {}),
    },
  };
}

let lastChartKey = "";
let lastChartContext = "";

function renderChart(stock) {
  const chartKey = [
    stock?.symbol || "",
    stock?._summary ? "s" : "f",
    stock?.updatedAt || "",
    state.activeChart,
    state.dupontPeriod,
    state.revenueMode,
    state.capitalMode,
    state.strategyMode,
    state.dailyRange,
  ].join("|");
  if (state.chartInstance && chartKey === lastChartKey) {
    return;
  }
  const chartContext = [
    stock?.symbol || "",
    state.activeChart,
    state.dupontPeriod,
    state.revenueMode,
    state.capitalMode,
    state.strategyMode,
    state.dailyRange,
  ].join("|");
  const isSameContextRefresh = Boolean(state.chartInstance) && chartContext === lastChartContext;
  lastChartKey = chartKey;
  lastChartContext = chartContext;

  const prevAnimation = Chart.defaults.animation;
  if (isSameContextRefresh) {
    Chart.defaults.animation = false;
  }
  try {
    renderChartInner(stock);
  } finally {
    if (isSameContextRefresh) {
      Chart.defaults.animation = prevAnimation;
    }
  }
}

function renderChartInner(stock) {
  hideLegendTip();
  if (state.chartInstance) {
    state.chartInstance.destroy();
    state.chartInstance = null;
  }

  const active = state.activeChart;
  const showInfoBar = [
    "dupont", "roic", "structure", "liquidity", "nonop", "revenue",
    "cashflow", "ccc", "eval", "capital", "strategy", "daily",
  ].includes(active);
  els.dupontControls.classList.toggle("hidden", !showInfoBar);
  if (els.dupontPeriodToggle) els.dupontPeriodToggle.classList.toggle("hidden", active !== "dupont");
  if (els.revenueModeToggle) els.revenueModeToggle.classList.toggle("hidden", active !== "revenue");
  if (els.capitalModeToggle) els.capitalModeToggle.classList.toggle("hidden", active !== "capital");
  if (els.strategyModeToggle) els.strategyModeToggle.classList.toggle("hidden", active !== "strategy");
  if (els.dailyRangeToggle) els.dailyRangeToggle.classList.toggle("hidden", active !== "daily");

  const ctx = els.detailChartCanvas.getContext("2d");
  const commonScales = {
    x: { ticks: { color: "#94a3b8", maxTicksLimit: 10 }, grid: { color: "rgba(148,163,184,0.08)" } },
    y: { ticks: { color: "#94a3b8" }, grid: { color: "rgba(148,163,184,0.1)" } },
  };
  const commonPlugins = buildChartPlugins();

  if (active === "dupont") {
    const period = getActiveDupontPeriod(stock);
    const series = getEffectiveDupontSeries(stock);
    const latest = series[series.length - 1];
    if (latest) {
      const periodNote = period === "quarterly" ? ` · 4Q Ann. · ${latest.date}` : ` · ${latest.date}`;
      els.dupontFormula.innerHTML =
        `${tip("ROE", "Return on Equity = Net Income / Shareholders' Equity (4-quarter annualized when Quarterly)")} <strong>${fmtNum(latest.roe, "%")}</strong> = ` +
        `${tip("Net Margin", "Return on Sales (ROS) = Net Income / Revenue")} <strong>${fmtNum(latest.ros, "%")}</strong> × ` +
        `${tip("Asset Turnover", "Total Asset Turnover (ATO) = Revenue / Total Assets (4-quarter annualized when Quarterly)")} <strong>${fmtNum(latest.ato, "%")}</strong> × ` +
        `${tip("Equity Multiplier", "Financial Leverage (EM) = Total Assets / Shareholders' Equity")} <strong>${fmtNum(latest.equity_multiplier, "x")}</strong> ` +
        `(${tip("ROA", "Return on Assets = Net Income / Total Assets (4-quarter annualized when Quarterly)")} <strong>${fmtNum(latest.roa, "%")}</strong>${periodNote})`;
    } else {
      els.dupontFormula.textContent = "No DuPont data yet — click Sync Live Data to compute.";
    }

    state.chartInstance = new Chart(ctx, {
      type: "line",
      data: {
        labels: series.map((d) => d.date),
        datasets: [
          {
            label: "ROE (%)",
            data: series.map((d) => d.roe),
            borderColor: "#38bdf8",
            backgroundColor: "#38bdf8",
            pointStyle: "circle",
            pointRadius: 5.5,
            pointHoverRadius: 7.5,
            tension: 0,
            yAxisID: "y",
          },
          {
            label: "ROA (%)",
            data: series.map((d) => d.roa),
            borderColor: "#34d399",
            backgroundColor: "#34d399",
            pointStyle: "rect",
            pointRadius: 5.5,
            pointHoverRadius: 7.5,
            tension: 0,
            yAxisID: "y",
          },
          {
            label: "Net Margin ROS (%)",
            data: series.map((d) => d.ros),
            borderColor: "#f472b6",
            backgroundColor: "#f472b6",
            pointStyle: "triangle",
            pointRadius: 6,
            pointHoverRadius: 8,
            tension: 0,
            yAxisID: "y",
          },
          {
            label: "Asset Turnover ATO (%)",
            data: series.map((d) => d.ato),
            borderColor: "#fbbf24",
            backgroundColor: "#fbbf24",
            borderDash: [5, 3],
            pointStyle: "rectRot",
            pointRadius: 6,
            pointHoverRadius: 8,
            tension: 0,
            yAxisID: "yAto",
          },
          {
            label: "Equity Multiplier EM (x)",
            data: series.map((d) => d.equity_multiplier),
            borderColor: "#a78bfa",
            backgroundColor: "#a78bfa",
            pointStyle: "crossRot",
            pointRadius: 6.5,
            pointHoverRadius: 8.5,
            tension: 0,
            yAxisID: "yEm",
          },
        ],
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        interaction: { mode: "index", intersect: false },
        plugins: buildChartPlugins({
          usePointStyle: true,
          labelFormatter: (item) => {
            const suffix = item.dataset.yAxisID === "yEm" ? "x" : "%";
            return `${item.dataset.label}: ${fmtNum(item.parsed.y, suffix)}`;
          },
        }),
        scales: {
          x: commonScales.x,
          y: {
            position: "left",
            ticks: { color: "#94a3b8", callback: (v) => `${v}%` },
            grid: { color: "rgba(148,163,184,0.1)" },
            title: { display: true, text: "ROE / ROA / ROS (%)", color: "#94a3b8", font: { size: 10 } },
          },
          yAto: {
            position: "left",
            ticks: { color: "#fbbf24", callback: (v) => `${v}%` },
            grid: { drawOnChartArea: false },
            title: { display: true, text: "ATO (%)", color: "#fbbf24", font: { size: 10 } },
          },
          yEm: {
            position: "right",
            ticks: { color: "#a78bfa", callback: (v) => `${v}x` },
            grid: { drawOnChartArea: false },
            title: { display: true, text: "Equity Multiplier (x)", color: "#a78bfa", font: { size: 10 } },
          },
        },
      },
    });
  } else if (active === "roic") {
    const series = stock.roicSeries || [];
    const latest = series[series.length - 1];
    if (latest) {
      els.dupontFormula.innerHTML =
        `${tip("TTM ROIC", "Trailing 12-month NOPAT / Avg Invested Capital (Equity + Interest-bearing Debt − Cash)")} <strong>${fmtNum(latest.ttmRoicPct, "%")}</strong> · ` +
        `${tip("Q Ann. ROIC", "Latest quarter NOPAT × 4 / Avg Invested Capital")} <strong>${fmtNum(latest.roicPct, "%")}</strong> · ` +
        `${tip("Q NOPAT", "Operating Income × (1 − effective tax rate) in 100M TWD")} <strong>${fmtNum(latest.nopatBn)}</strong> · ` +
        `${tip("Invested Capital", "Total Equity + Interest-bearing Debt − Cash in 100M TWD")} <strong>${fmtNum(latest.investedCapitalBn)}</strong> · ${latest.date}`;
    } else {
      els.dupontFormula.textContent = "No ROIC data yet — click Sync to compute (not applicable to banks/insurers).";
    }

    state.chartInstance = new Chart(ctx, {
      type: "line",
      data: {
        labels: series.map((d) => d.date),
        datasets: [
          {
            label: "TTM ROIC (%)",
            data: series.map((d) => d.ttmRoicPct),
            borderColor: "#38bdf8",
            backgroundColor: "#38bdf8",
            pointStyle: "circle",
            pointRadius: 5.5,
            pointHoverRadius: 7.5,
            tension: 0,
          },
          {
            label: "Quarterly Ann. ROIC (%)",
            data: series.map((d) => d.roicPct),
            borderColor: "#34d399",
            backgroundColor: "#34d399",
            pointStyle: "rect",
            pointRadius: 4.5,
            pointHoverRadius: 6.5,
            borderDash: [4, 4],
            tension: 0,
          },
        ],
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        interaction: { mode: "index", intersect: false },
        plugins: buildChartPlugins({
          legend: { labels: { color: "#cbd5e1", usePointStyle: true } },
          labelFormatter: (item) => `${item.dataset.label}: ${fmtNum(item.parsed.y, "%")}`,
        }),
        scales: {
          x: commonScales.x,
          y: {
            ticks: { color: "#94a3b8", callback: (v) => `${v}%` },
            grid: { color: "rgba(148,163,184,0.1)" },
            title: { display: true, text: "ROIC (%)", color: "#94a3b8", font: { size: 10 } },
          },
        },
      },
    });
  } else if (active === "structure") {
    const series = stock.financialStructure || [];
    const latest = series[series.length - 1];
    els.dupontFormula.innerHTML = latest
      ? `${tip("Equity Ratio", "Shareholders' Equity / Total Assets — higher indicates a stronger balance sheet")} <strong>${fmtNum(latest.equityRatioPct, "%")}</strong> · ` +
        `${tip("Liabilities Ratio", "Total Liabilities / Total Assets — under 50% is generally considered conservative")} <strong>${fmtNum(latest.liabilitiesRatioPct, "%")}</strong> · ` +
        `${tip("Equity Multiplier", "Total Assets / Shareholders' Equity — measures financial leverage")} <strong>${fmtNum(latest.equityMultiplier, "x")}</strong> ` +
        `(${latest.date})`
      : "No Financial Structure data yet — click Sync Live Data.";

    state.chartInstance = new Chart(ctx, {
      type: "line",
      data: {
        labels: series.map((d) => d.date),
        datasets: [
          {
            label: "Equity Ratio (%)",
            data: series.map((d) => d.equityRatioPct),
            borderColor: "#34d399",
            backgroundColor: "rgba(52, 211, 153, 0.12)",
            fill: true,
            tension: 0,
            pointRadius: 5.5,
            pointHoverRadius: 7.5,
            yAxisID: "y",
          },
          {
            label: "Liabilities Ratio (%)",
            data: series.map((d) => d.liabilitiesRatioPct),
            borderColor: "#f87171",
            backgroundColor: "rgba(248, 113, 113, 0.1)",
            fill: true,
            tension: 0,
            pointRadius: 5.5,
            pointHoverRadius: 7.5,
            yAxisID: "y",
          },
          {
            label: "Equity Multiplier (x)",
            data: series.map((d) => d.equityMultiplier),
            borderColor: "#a78bfa",
            borderDash: [5, 3],
            tension: 0,
            pointRadius: 5.5,
            pointHoverRadius: 7.5,
            yAxisID: "yEm",
          },
        ],
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        interaction: { mode: "index", intersect: false },
        plugins: buildChartPlugins({
          labelFormatter: (item) => {
            const suffix = item.dataset.yAxisID === "yEm" ? "x" : "%";
            return `${item.dataset.label}: ${fmtNum(item.parsed.y, suffix)}`;
          },
        }),
        scales: {
          x: commonScales.x,
          y: {
            position: "left",
            min: 0,
            max: 100,
            ticks: { color: "#94a3b8", callback: (v) => `${v}%` },
            grid: { color: "rgba(148,163,184,0.1)" },
            title: { display: true, text: "Ratio (%)", color: "#94a3b8", font: { size: 10 } },
          },
          yEm: {
            position: "right",
            ticks: { color: "#a78bfa", callback: (v) => `${v}x` },
            grid: { drawOnChartArea: false },
            title: { display: true, text: "Equity Multiplier (x)", color: "#a78bfa", font: { size: 10 } },
          },
        },
      },
      plugins: [makeGuidesPlugin([{ value: 50, color: "rgba(251, 191, 36, 0.55)", label: "50% guideline" }])],
    });
  } else if (active === "liquidity") {
    const series = stock.liquidityRatios || [];
    const latest = series[series.length - 1];
    els.dupontFormula.innerHTML = latest
      ? `${tip("Current Ratio", "Current Assets / Current Liabilities — short-term debt coverage (target ≥ 200%)")} <strong>${fmtNum(latest.currentRatioPct, "%")}</strong> (target ≥ 200%) · ` +
        `${tip("Quick Ratio", "(Current Assets − Inventory − Prepayments) / Current Liabilities — immediate liquidity (target ≥ 100%)")} <strong>${fmtNum(latest.quickRatioPct, "%")}</strong> (target ≥ 100%) · ` +
        `${latest.date}`
      : "No Liquidity Ratio data yet — click Sync Live Data.";

    state.chartInstance = new Chart(ctx, {
      type: "line",
      data: {
        labels: series.map((d) => d.date),
        datasets: [
          {
            label: "Current Ratio (%)",
            data: series.map((d) => d.currentRatioPct),
            borderColor: "#38bdf8",
            backgroundColor: "rgba(56, 189, 248, 0.14)",
            fill: true,
            tension: 0,
            pointRadius: 5.5,
            pointHoverRadius: 7.5,
          },
          {
            label: "Quick Ratio (%)",
            data: series.map((d) => d.quickRatioPct),
            borderColor: "#fbbf24",
            backgroundColor: "rgba(251, 191, 36, 0.08)",
            fill: false,
            tension: 0,
            pointRadius: 5.5,
            pointHoverRadius: 7.5,
          },
        ],
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        interaction: { mode: "index", intersect: false },
        plugins: buildChartPlugins({
          labelFormatter: (item) => `${item.dataset.label}: ${fmtNum(item.parsed.y, "%")}`,
        }),
        scales: {
          x: commonScales.x,
          y: {
            suggestedMin: 0,
            ticks: { color: "#94a3b8", callback: (v) => `${v}%` },
            grid: { color: "rgba(148,163,184,0.1)" },
            title: { display: true, text: "Ratio (%)", color: "#94a3b8", font: { size: 10 } },
          },
        },
      },
      plugins: [
        makeGuidesPlugin([
          { value: 200, color: "rgba(52, 211, 153, 0.6)", label: "200% Current" },
          { value: 100, color: "rgba(251, 191, 36, 0.6)", label: "100% Quick" },
        ]),
      ],
    });
  } else if (active === "nonop") {
    const series = stock.nonOpAndLtInv || [];
    const latest = series[series.length - 1];
    els.dupontFormula.innerHTML = latest
      ? `${tip("Non-op Income Ratio", "Non-operating Income & Expense / |Pre-tax Income| — shows reliance on non-core earnings")} <strong>${fmtNum(latest.nonOpIncomeRatioPct, "%")}</strong> · ` +
        `${tip("Long-term Inv / Assets", "Non-current Financial & Equity-Method Investments / Total Assets")} <strong>${fmtNum(latest.ltInvestmentsRatioPct, "%")}</strong> · ` +
        `${latest.date}`
      : "No Non-op / Long-term Inv. data yet — click Sync Live Data.";

    const nonOpRaw = series.map((d) => d.nonOpIncomeRatioPct);
    state.chartInstance = new Chart(ctx, {
      type: "line",
      data: {
        labels: series.map((d) => d.date),
        datasets: [
          {
            label: "Non-op Income Ratio (%)",
            data: nonOpRaw.map((v) => symlogEncode(v)),
            rawData: nonOpRaw,
            borderColor: "#f472b6",
            backgroundColor: "#f472b6",
            tension: 0,
            pointRadius: 5.5,
            pointHoverRadius: 7.5,
            yAxisID: "y",
          },
          {
            label: "Long-term Investments / Assets (%)",
            data: series.map((d) => d.ltInvestmentsRatioPct),
            borderColor: "#38bdf8",
            backgroundColor: "rgba(56, 189, 248, 0.14)",
            fill: true,
            tension: 0,
            pointRadius: 5.5,
            pointHoverRadius: 7.5,
            yAxisID: "yLt",
          },
        ],
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        interaction: { mode: "index", intersect: false },
        plugins: buildChartPlugins({
          labelFormatter: (item) => {
            const raw = Array.isArray(item.dataset.rawData) ? item.dataset.rawData[item.dataIndex] : item.parsed.y;
            return `${item.dataset.label}: ${fmtNum(raw, "%")}`;
          },
        }),
        scales: {
          x: commonScales.x,
          y: buildSymlogYAxis(nonOpRaw, {
            position: "left",
            color: "#f472b6",
            title: "Non-op Income (%, log)",
          }),
          yLt: {
            position: "right",
            suggestedMin: 0,
            ticks: { color: "#38bdf8", callback: (v) => `${v}%` },
            grid: { drawOnChartArea: false },
            title: { display: true, text: "LT Investments / Assets (%)", color: "#38bdf8", font: { size: 10 } },
          },
        },
      },
      plugins: [makeGuidesPlugin([{ value: 0, axis: "y", color: "rgba(148, 163, 184, 0.55)", label: "0%" }])],
    });
  } else if (active === "revenue") {
    const rev = stock.monthlyRevenue || [];
    const latest = rev[rev.length - 1];
    els.dupontFormula.innerHTML = latest
      ? `${tip("Rev", "Single-month Operating Revenue")} <strong>${fmtNum(latest.revenueBn)}</strong> · ` +
        `${tip("MA3", "3-Month Moving Average of Monthly Revenue (short-term trend)")} <strong>${fmtNum(latest.ma3Bn)}</strong> · ` +
        `${tip("MA12", "12-Month Moving Average of Monthly Revenue (long-term trend)")} <strong>${fmtNum(latest.ma12Bn)}</strong> (${tip("100M TWD", "Unit: 100 Million New Taiwan Dollars (NT$100,000,000)")}) · ` +
        `${tip("YoY", "Year-over-Year Monthly Revenue Growth vs. same month last year")} <strong>${fmtSigned(latest.yoyPct, "%")}</strong> · ` +
        `${tip("Acc. YoY", "Year-to-Date Accumulated Revenue Growth vs. same Jan–current period last year")} <strong>${fmtSigned(latest.accYoyPct, "%")}</strong> (${latest.month})`
      : "No monthly revenue data yet.";

    if (state.revenueMode === "ma") {
      state.chartInstance = new Chart(ctx, {
        data: {
          labels: rev.map((r) => r.month),
          datasets: [
            {
              type: "bar",
              label: "Monthly Revenue (100M TWD)",
              data: rev.map((r) => r.revenueBn),
              backgroundColor: "rgba(56, 189, 248, 0.35)",
              borderColor: "rgba(56, 189, 248, 0.65)",
              borderWidth: 1,
            },
            {
              type: "line",
              label: "MA3 (3M Avg)",
              data: rev.map((r) => r.ma3Bn),
              borderColor: "#fbbf24",
              backgroundColor: "#fbbf24",
              borderWidth: 2.2,
              tension: 0,
              pointRadius: 4.5,
              pointHoverRadius: 7,
            },
            {
              type: "line",
              label: "MA12 (12M Avg)",
              data: rev.map((r) => r.ma12Bn),
              borderColor: "#a78bfa",
              backgroundColor: "#a78bfa",
              borderWidth: 2.2,
              borderDash: [5, 3],
              tension: 0,
              pointRadius: 4.5,
              pointHoverRadius: 7,
            },
          ],
        },
        options: {
          responsive: true,
          maintainAspectRatio: false,
          interaction: { mode: "index", intersect: false },
          plugins: buildChartPlugins({
            labelFormatter: (item) => `${item.dataset.label}: ${fmtNum(item.parsed.y)} (100M TWD)`,
          }),
          scales: {
            x: commonScales.x,
            y: {
              ...commonScales.y,
              title: { display: true, text: "Revenue (100M TWD)", color: "#94a3b8", font: { size: 10 } },
            },
          },
        },
      });
    } else if (state.revenueMode === "acc") {
      state.chartInstance = new Chart(ctx, {
        data: {
          labels: rev.map((r) => r.month),
          datasets: [
            {
              type: "bar",
              label: "Acc. YoY (%)",
              data: rev.map((r) => r.accYoyPct),
              backgroundColor: rev.map((r) =>
                (r.accYoyPct ?? 0) >= 0 ? "rgba(52, 211, 153, 0.6)" : "rgba(248, 113, 113, 0.6)",
              ),
              borderRadius: 3,
            },
            {
              type: "line",
              label: "Monthly YoY (%)",
              data: rev.map((r) => r.yoyPct),
              borderColor: "#fbbf24",
              backgroundColor: "#fbbf24",
              tension: 0,
              pointRadius: 4.5,
              pointHoverRadius: 7,
            },
          ],
        },
        options: {
          responsive: true,
          maintainAspectRatio: false,
          interaction: { mode: "index", intersect: false },
          plugins: buildChartPlugins({
            labelFormatter: (item) => `${item.dataset.label}: ${fmtSigned(item.parsed.y, "%")}`,
          }),
          scales: {
            x: commonScales.x,
            y: {
              ticks: { color: "#94a3b8", callback: (v) => `${v}%` },
              grid: { color: "rgba(148,163,184,0.1)" },
              title: { display: true, text: "YoY (%)", color: "#94a3b8", font: { size: 10 } },
            },
          },
        },
        plugins: [makeGuidesPlugin([{ value: 0, color: "rgba(148, 163, 184, 0.6)", label: "0%" }])],
      });
    } else {
      state.chartInstance = new Chart(ctx, {
        data: {
          labels: rev.map((r) => r.month),
          datasets: [
            {
              type: "bar",
              label: "Revenue (100M TWD)",
              data: rev.map((r) => r.revenueBn),
              backgroundColor: "rgba(56, 189, 248, 0.55)",
              yAxisID: "y",
            },
            {
              type: "line",
              label: "YoY %",
              data: rev.map((r) => r.yoyPct),
              borderColor: "#fbbf24",
              backgroundColor: "#fbbf24",
              pointRadius: 4.5,
              pointHoverRadius: 7,
              tension: 0,
              yAxisID: "y1",
            },
          ],
        },
        options: {
          responsive: true,
          maintainAspectRatio: false,
          interaction: { mode: "index", intersect: false },
          plugins: commonPlugins,
          scales: {
            x: commonScales.x,
            y: { ...commonScales.y, position: "left" },
            y1: {
              ticks: { color: "#fbbf24", callback: (v) => `${v}%` },
              grid: { drawOnChartArea: false },
              position: "right",
            },
          },
        },
        plugins: [makeGuidesPlugin([{ value: 0, axis: "y1", color: "rgba(251, 191, 36, 0.45)", label: "0%" }])],
      });
    }
  } else if (active === "cashflow") {
    const series = stock.cashFlowSeries || [];
    const latest = series[series.length - 1];
    els.dupontFormula.innerHTML = latest
      ? `${tip("Operating CF", "Cash Flow from Operating Activities — cash generated by core operations")} <strong>${fmtNum(latest.operatingBn)}</strong> · ` +
        `${tip("Investing CF", "Cash Flow from Investing Activities — usually negative due to CapEx and equipment purchases")} <strong>${fmtNum(latest.investingBn)}</strong> · ` +
        `${tip("FCF", "Free Cash Flow = Operating CF + Investing CF — cash left for dividends, buybacks, or debt reduction")} <strong>${fmtNum(latest.freeCashFlowBn)}</strong> · ` +
        `${tip("OpCF − Net Income", "Operating Cash Flow minus Net Income — positive means accounting profit is backed by real cash")} <strong>${fmtSigned(latest.opMinusNetIncomeBn)}</strong> (${tip("100M TWD", "Unit: 100 Million New Taiwan Dollars (NT$100,000,000)")} · ${latest.date})`
      : "No Cash Flow data yet — click Sync Live Data.";

    state.chartInstance = new Chart(ctx, {
      data: {
        labels: series.map((d) => d.date),
        datasets: [
          {
            type: "bar",
            label: "Operating CF (100M TWD)",
            data: series.map((d) => d.operatingBn),
            backgroundColor: "rgba(56, 189, 248, 0.45)",
          },
          {
            type: "bar",
            label: "Investing CF (100M TWD)",
            data: series.map((d) => d.investingBn),
            backgroundColor: "rgba(248, 113, 113, 0.45)",
          },
          {
            type: "line",
            label: "Free Cash Flow (100M TWD)",
            data: series.map((d) => d.freeCashFlowBn),
            borderColor: "#34d399",
            backgroundColor: "#34d399",
            borderWidth: 2.4,
            tension: 0,
            pointRadius: 5.5,
            pointHoverRadius: 7.5,
          },
          {
            type: "line",
            label: "OpCF − Net Income (100M TWD)",
            data: series.map((d) => d.opMinusNetIncomeBn),
            borderColor: "#fbbf24",
            backgroundColor: "#fbbf24",
            borderWidth: 2,
            borderDash: [5, 3],
            tension: 0,
            pointRadius: 5.5,
            pointHoverRadius: 7.5,
          },
        ],
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        interaction: { mode: "index", intersect: false },
        plugins: buildChartPlugins({
          labelFormatter: (item) => `${item.dataset.label}: ${fmtNum(item.parsed.y)}`,
        }),
        scales: {
          x: commonScales.x,
          y: {
            ...commonScales.y,
            title: { display: true, text: "Cash Flow (100M TWD / Quarter)", color: "#94a3b8", font: { size: 10 } },
          },
        },
      },
      plugins: [makeGuidesPlugin([{ value: 0, color: "rgba(148, 163, 184, 0.6)", label: "0" }])],
    });
  } else if (active === "ccc") {
    const series = stock.cccSeries || [];
    const latest = series[series.length - 1];
    els.dupontFormula.innerHTML = latest
      ? `${tip("CCC", "Cash Conversion Cycle = DIO + DSO − DPO — days cash stays tied up in working capital (lower is better)")} <strong>${fmtNum(latest.ccc, " d")}</strong> = ` +
        `${tip("DIO", "Days Inventory Outstanding = (Avg. Inventory / COGS) × 90 — days to sell inventory")} <strong>${fmtNum(latest.dio, " d")}</strong> + ` +
        `${tip("DSO", "Days Sales Outstanding = (Avg. Receivables / Revenue) × 90 — days to collect from customers")} <strong>${fmtNum(latest.dso, " d")}</strong> − ` +
        `${tip("DPO", "Days Payable Outstanding = (Avg. Payables / COGS) × 90 — days taken to pay suppliers")} <strong>${fmtNum(latest.dpo, " d")}</strong> (${latest.date})`
      : "No Cash Conversion Cycle data yet — click Sync Live Data.";

    state.chartInstance = new Chart(ctx, {
      type: "line",
      data: {
        labels: series.map((d) => d.date),
        datasets: [
          {
            label: "CCC (days)",
            data: series.map((d) => d.ccc),
            borderColor: "#38bdf8",
            backgroundColor: "rgba(56, 189, 248, 0.14)",
            fill: true,
            borderWidth: 2.5,
            tension: 0,
            pointRadius: 6,
            pointHoverRadius: 8,
          },
          {
            label: "DIO — Inventory (days)",
            data: series.map((d) => d.dio),
            borderColor: "#fbbf24",
            tension: 0,
            pointRadius: 5.5,
            pointHoverRadius: 7.5,
          },
          {
            label: "DSO — Receivables (days)",
            data: series.map((d) => d.dso),
            borderColor: "#f472b6",
            tension: 0,
            pointRadius: 5.5,
            pointHoverRadius: 7.5,
          },
          {
            label: "DPO — Payables (days)",
            data: series.map((d) => d.dpo),
            borderColor: "#34d399",
            borderDash: [5, 3],
            tension: 0,
            pointRadius: 5.5,
            pointHoverRadius: 7.5,
          },
        ],
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        interaction: { mode: "index", intersect: false },
        plugins: buildChartPlugins({
          labelFormatter: (item) => `${item.dataset.label}: ${fmtNum(item.parsed.y, " days")}`,
        }),
        scales: {
          x: commonScales.x,
          y: {
            ticks: { color: "#94a3b8", callback: (v) => `${v}d` },
            grid: { color: "rgba(148,163,184,0.1)" },
            title: { display: true, text: "Days", color: "#94a3b8", font: { size: 10 } },
          },
        },
      },
    });
  } else if (active === "capital") {
    const series = stock.capitalStructure || [];
    const latest = series[series.length - 1];
    const totalBn = latest ? Number((latest.spoBn + latest.earningsBn + latest.reserveBn).toFixed(2)) : null;
    els.dupontFormula.innerHTML = latest
      ? `${tip("SPO", "Seasoned Public Offering / Cash Capital Increase — paid-in capital raised directly from shareholders in cash")} <strong>${fmtNum(latest.spoPct, "%")}</strong> · ` +
        `${tip("Cap. Earnings", "Capitalization of Retained Earnings — paid-in capital grown organically from reinvested profits (stock dividends)")} <strong>${fmtNum(latest.earningsPct, "%")}</strong> · ` +
        `${tip("Cap. Reserve &amp; Others", "Capitalization of Capital Reserve, Mergers, Employee Bonuses & other paid-in capital sources")} <strong>${fmtNum(latest.reservePct, "%")}</strong> · ` +
        `${tip("Total", "Total Paid-in Share Capital = SPO + Cap. Earnings + Cap. Reserve & Others")} <strong>${fmtNum(totalBn)}</strong> (${tip("100M TWD", "Unit: 100 Million New Taiwan Dollars (NT$100,000,000)")} · ${latest.year})`
      : "No Capital Structure data yet — click Sync Live Data.";

    const isPct = state.capitalMode !== "amount";
    state.chartInstance = new Chart(ctx, {
      type: "bar",
      data: {
        labels: series.map((d) => String(d.year)),
        datasets: [
          {
            label: isPct ? "SPO (%)" : "SPO (100M TWD)",
            data: series.map((d) => (isPct ? d.spoPct : d.spoBn)),
            backgroundColor: "rgba(248, 113, 113, 0.78)",
          },
          {
            label: isPct ? "Cap. Earnings (%)" : "Cap. Earnings (100M TWD)",
            data: series.map((d) => (isPct ? d.earningsPct : d.earningsBn)),
            backgroundColor: "rgba(52, 211, 153, 0.78)",
          },
          {
            label: isPct ? "Cap. Reserve & Others (%)" : "Cap. Reserve & Others (100M TWD)",
            data: series.map((d) => (isPct ? d.reservePct : d.reserveBn)),
            backgroundColor: "rgba(56, 189, 248, 0.78)",
          },
        ],
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        interaction: { mode: "index", intersect: false },
        plugins: buildChartPlugins({
          labelFormatter: (item) =>
            `${item.dataset.label}: ${fmtNum(item.parsed.y, isPct ? "%" : "")}`,
        }),
        scales: {
          x: {
            ...commonScales.x,
            stacked: true,
            ticks: { color: "#94a3b8", maxTicksLimit: 14 },
          },
          y: {
            stacked: true,
            min: 0,
            ...(isPct ? { max: 100 } : {}),
            ticks: {
              color: "#94a3b8",
              callback: (v) => (isPct ? `${v}%` : `${v}`),
            },
            grid: { color: "rgba(148,163,184,0.1)" },
            title: {
              display: true,
              text: isPct ? "Capital Share (%)" : "Paid-in Capital (100M TWD)",
              color: "#94a3b8",
              font: { size: 10 },
            },
          },
        },
      },
    });
  } else if (active === "eval") {
    const series = stock.evaluationIndex || [];
    const latest = series[series.length - 1];
    if (latest) {
      const vals = [
        latest.inventoryIndex,
        latest.receivableIndex,
        latest.grossProfitIndex,
        latest.sgaIndex,
        latest.payableIndex,
      ].filter((v) => v !== null && v !== undefined);
      const healthyCount = vals.filter((v) => v <= 0).length;
      els.dupontFormula.innerHTML =
        `${tip("Healthy", "Indices ≤ 0% are healthy; > 0% flag potential earnings-quality warnings")} <strong>${healthyCount}/${vals.length}</strong> · ` +
        `${tip("Inv", "Inventory Index = Inventory Growth − Revenue Growth (vs. prior 1–2yr same-quarter avg)")} <strong>${fmtSigned(latest.inventoryIndex, "%")}</strong> · ` +
        `${tip("Rec", "Receivable Index = Receivables Growth − Revenue Growth")} <strong>${fmtSigned(latest.receivableIndex, "%")}</strong> · ` +
        `${tip("GP", "Gross Profit Index = Revenue Growth − Gross Profit Growth")} <strong>${fmtSigned(latest.grossProfitIndex, "%")}</strong> · ` +
        `${tip("SGA", "SGA Index = Operating Expense Growth − Revenue Growth")} <strong>${fmtSigned(latest.sgaIndex, "%")}</strong> · ` +
        `${tip("Pay", "Payable Index = Revenue Growth − Payables Growth")} <strong>${fmtSigned(latest.payableIndex, "%")}</strong> (${latest.date})`;
    } else {
      els.dupontFormula.textContent = "No Evaluation Index data yet — click Sync Live Data.";
    }

    const invRaw = series.map((d) => d.inventoryIndex);
    const recRaw = series.map((d) => d.receivableIndex);
    const gpRaw = series.map((d) => d.grossProfitIndex);
    const sgaRaw = series.map((d) => d.sgaIndex);
    const payRaw = series.map((d) => d.payableIndex);
    const allEvalRaw = [...invRaw, ...recRaw, ...gpRaw, ...sgaRaw, ...payRaw];

    state.chartInstance = new Chart(ctx, {
      type: "bar",
      data: {
        labels: series.map((d) => d.date),
        datasets: [
          {
            label: "Inventory Index (%)",
            data: invRaw.map((v) => symlogEncode(v)),
            rawData: invRaw,
            borderColor: "#fbbf24",
            backgroundColor: "rgba(251, 191, 36, 0.8)",
            borderWidth: 1,
            borderRadius: 3,
          },
          {
            label: "Receivable Index (%)",
            data: recRaw.map((v) => symlogEncode(v)),
            rawData: recRaw,
            borderColor: "#f472b6",
            backgroundColor: "rgba(244, 114, 182, 0.8)",
            borderWidth: 1,
            borderRadius: 3,
          },
          {
            label: "Gross Profit Index (%)",
            data: gpRaw.map((v) => symlogEncode(v)),
            rawData: gpRaw,
            borderColor: "#38bdf8",
            backgroundColor: "rgba(56, 189, 248, 0.8)",
            borderWidth: 1,
            borderRadius: 3,
          },
          {
            label: "SGA Index (%)",
            data: sgaRaw.map((v) => symlogEncode(v)),
            rawData: sgaRaw,
            borderColor: "#a78bfa",
            backgroundColor: "rgba(167, 139, 250, 0.8)",
            borderWidth: 1,
            borderRadius: 3,
          },
          {
            label: "Payable Index (%)",
            data: payRaw.map((v) => symlogEncode(v)),
            rawData: payRaw,
            borderColor: "#34d399",
            backgroundColor: "rgba(52, 211, 153, 0.8)",
            borderWidth: 1,
            borderRadius: 3,
          },
        ],
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        interaction: { mode: "index", intersect: false },
        plugins: buildChartPlugins({
          labelFormatter: (item) => {
            const raw = Array.isArray(item.dataset.rawData) ? item.dataset.rawData[item.dataIndex] : item.parsed.y;
            return `${item.dataset.label}: ${fmtSigned(raw, "%")}`;
          },
        }),
        scales: {
          x: commonScales.x,
          y: buildSymlogYAxis(allEvalRaw, {
            color: "#94a3b8",
            title: "Index (%, log — ≤ 0% Healthy, > 0% Warning)",
            signed: true,
          }),
        },
      },
      plugins: [makeGuidesPlugin([{ value: 0, color: "rgba(248, 113, 113, 0.7)", label: "0% warning threshold" }])],
    });
  } else if (active === "strategy") {
    const strat = stock.expectedPriceRange || null;
    const yearly = strat?.yearly || [];
    if (strat && yearly.length) {
      els.dupontFormula.innerHTML =
        `${tip("Current", "Latest daily closing price in TWD")} <strong>${fmtNum(stock.closePrice)}</strong> · ` +
        `${tip("Expected Low (Buy)", "Target Buy Price = (Latest ROE / Avg. Low Expected ROE) × Latest Book Value")} <strong>${fmtNum(strat.expectedLow)}</strong> · ` +
        `${tip("Expected High (Sell)", "Target Sell Price = (Latest ROE / Avg. High Expected ROE) × Latest Book Value")} <strong>${fmtNum(strat.expectedHigh)}</strong> · ` +
        `${tip("BVPS", "Latest Book Value per Share (Equity / Shares) in TWD")} <strong>${fmtNum(strat.latestBookValue)}</strong> · ` +
        `${tip("ROE", "Latest Annual / TTM Return on Equity used for projection")} <strong>${fmtNum(strat.latestRoePct, "%")}</strong>`;
    } else {
      els.dupontFormula.textContent = "No Expected Price Range data yet — click Sync Live Data.";
    }

    if (state.strategyMode === "roe") {
      const guides = [];
      if (strat?.avgLowExpectedRoePct) {
        guides.push({
          value: strat.avgLowExpectedRoePct,
          color: "rgba(52, 211, 153, 0.75)",
          label: `Avg Low Exp. ROE ${fmtNum(strat.avgLowExpectedRoePct, "%")}`,
        });
      }
      if (strat?.avgHighExpectedRoePct) {
        guides.push({
          value: strat.avgHighExpectedRoePct,
          color: "rgba(248, 113, 113, 0.75)",
          label: `Avg High Exp. ROE ${fmtNum(strat.avgHighExpectedRoePct, "%")}`,
        });
      }
      state.chartInstance = new Chart(ctx, {
        type: "line",
        data: {
          labels: yearly.map((d) => String(d.year)),
          datasets: [
            {
              label: "ROE (%)",
              data: yearly.map((d) => d.roePct),
              borderColor: "#38bdf8",
              backgroundColor: "#38bdf8",
              tension: 0,
              pointRadius: 6,
            pointHoverRadius: 8,
            },
            {
              label: "Low Expected ROE (%)",
              data: yearly.map((d) => d.lowExpectedRoePct),
              borderColor: "#34d399",
              backgroundColor: "#34d399",
              tension: 0,
              pointRadius: 6,
            pointHoverRadius: 8,
            },
            {
              label: "High Expected ROE (%)",
              data: yearly.map((d) => d.highExpectedRoePct),
              borderColor: "#f87171",
              backgroundColor: "#f87171",
              tension: 0,
              pointRadius: 6,
            pointHoverRadius: 8,
            },
          ],
        },
        options: {
          responsive: true,
          maintainAspectRatio: false,
          interaction: { mode: "index", intersect: false },
          plugins: buildChartPlugins({
            labelFormatter: (item) => `${item.dataset.label}: ${fmtNum(item.parsed.y, "%")}`,
          }),
          scales: {
            x: commonScales.x,
            y: {
              suggestedMin: 0,
              ticks: { color: "#94a3b8", callback: (v) => `${v}%` },
              grid: { color: "rgba(148,163,184,0.1)" },
              title: { display: true, text: "ROE / External Expected ROE (%)", color: "#94a3b8", font: { size: 10 } },
            },
          },
        },
        plugins: [makeGuidesPlugin(guides)],
      });
    } else {
      const guides = [];
      if (strat?.expectedHigh) {
        guides.push({
          value: strat.expectedHigh,
          color: "rgba(248, 113, 113, 0.85)",
          label: `Expected High (Sell) ${fmtNum(strat.expectedHigh)}`,
        });
      }
      if (stock.closePrice) {
        guides.push({
          value: stock.closePrice,
          color: "rgba(56, 189, 248, 0.8)",
          label: `Current ${fmtNum(stock.closePrice)}`,
        });
      }
      if (strat?.expectedLow) {
        guides.push({
          value: strat.expectedLow,
          color: "rgba(52, 211, 153, 0.85)",
          label: `Expected Low (Buy) ${fmtNum(strat.expectedLow)}`,
        });
      }
      const allPrices = [
        ...yearly.flatMap((d) => [d.highPrice, d.lowPrice]),
        strat?.expectedHigh,
        strat?.expectedLow,
        stock.closePrice,
      ].filter((v) => Number.isFinite(v) && v > 0);
      const maxVal = allPrices.length ? Math.max(...allPrices) * 1.08 : undefined;
      const minVal = allPrices.length ? Math.max(0, Math.min(...allPrices) * 0.9) : undefined;

      state.chartInstance = new Chart(ctx, {
        data: {
          labels: yearly.map((d) => String(d.year)),
          datasets: [
            {
              type: "bar",
              label: "Yearly High–Low Range (TWD)",
              data: yearly.map((d) => [d.lowPrice, d.highPrice]),
              backgroundColor: "rgba(56, 189, 248, 0.28)",
              borderColor: "rgba(56, 189, 248, 0.75)",
              borderWidth: 1.5,
              borderSkipped: false,
              borderRadius: 4,
              barPercentage: 0.45,
            },
            {
              type: "line",
              label: "Yearly High (TWD)",
              data: yearly.map((d) => d.highPrice),
              borderColor: "#f87171",
              backgroundColor: "#f87171",
              tension: 0,
              pointRadius: 6,
            pointHoverRadius: 8,
            },
            {
              type: "line",
              label: "Yearly Low (TWD)",
              data: yearly.map((d) => d.lowPrice),
              borderColor: "#34d399",
              backgroundColor: "#34d399",
              tension: 0,
              pointRadius: 6,
            pointHoverRadius: 8,
            },
          ],
        },
        options: {
          responsive: true,
          maintainAspectRatio: false,
          interaction: { mode: "index", intersect: false },
          plugins: buildChartPlugins({
            labelFormatter: (item) => {
              if (Array.isArray(item.raw)) {
                return `${item.dataset.label}: ${fmtNum(item.raw[0])} – ${fmtNum(item.raw[1])}`;
              }
              return `${item.dataset.label}: ${fmtNum(item.parsed.y)}`;
            },
          }),
          scales: {
            x: commonScales.x,
            y: {
              suggestedMin: minVal,
              suggestedMax: maxVal,
              ticks: { color: "#94a3b8" },
              grid: { color: "rgba(148,163,184,0.1)" },
              title: { display: true, text: "Price (TWD)", color: "#94a3b8", font: { size: 10 } },
            },
          },
        },
        plugins: [makeGuidesPlugin(guides)],
      });
    }
  } else if (active === "daily") {
    const allDays = stock.dailyPrices?.length ? stock.dailyPrices : (stock.weeklyPrices || []);
    const rangeCounts = { "1m": 22, "3m": 66, "6m": 130, "1y": 250 };
    const limit = rangeCounts[state.dailyRange] || 130;
    const series = allDays.slice(-limit);
    const latest = series[series.length - 1];
    els.dupontFormula.innerHTML = latest
      ? `${tip("Close", "Daily closing price in TWD")} <strong>${fmtNum(latest.close)}</strong> · ` +
        `${tip("Change", "Daily price change vs. previous trading day")} <strong>${fmtSigned(latest.spread)}</strong> · ` +
        `${tip("Open", "Daily opening price")} <strong>${fmtNum(latest.open)}</strong> · ` +
        `${tip("High", "Intraday high price")} <strong>${fmtNum(latest.high)}</strong> · ` +
        `${tip("Low", "Intraday low price")} <strong>${fmtNum(latest.low)}</strong> (${latest.tradeDate || latest.weekDate})`
      : "No daily price data yet — click Sync Live Data.";

    const dotRadius = series.length <= 30 ? 5 : series.length <= 75 ? 4 : series.length <= 140 ? 3 : 2.2;
    state.chartInstance = new Chart(ctx, {
      type: "line",
      data: {
        labels: series.map((d) => d.tradeDate || d.weekDate),
        datasets: [
          {
            label: "Daily Close (TWD)",
            data: series.map((d) => d.close),
            borderColor: "#38bdf8",
            backgroundColor: "rgba(56, 189, 248, 0.14)",
            fill: true,
            tension: 0,
            pointRadius: dotRadius,
            pointHoverRadius: Math.max(6.5, dotRadius + 2.5),
          },
        ],
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        interaction: { mode: "index", intersect: false },
        scales: {
          x: { ...commonScales.x, ticks: { color: "#94a3b8", maxTicksLimit: 12 } },
          y: {
            ...commonScales.y,
            title: { display: true, text: "Price (TWD)", color: "#94a3b8", font: { size: 10 } },
          },
        },
        plugins: buildChartPlugins({
          labelFormatter: (item) => {
            const bar = series[item.dataIndex];
            if (!bar) return `Daily Close: ${fmtNum(item.parsed.y)}`;
            return `Close: ${fmtNum(bar.close)} (O ${fmtNum(bar.open)} · H ${fmtNum(bar.high)} · L ${fmtNum(bar.low)})`;
          },
        }),
      },
    });
  } else if (active === "margins") {
    const q = stock.quarterlyFinancials || [];
    state.chartInstance = new Chart(ctx, {
      type: "line",
      data: {
        labels: q.map((r) => r.quarter),
        datasets: [
          { label: "Gross Margin %", data: q.map((r) => r.grossMarginPct), borderColor: "#38bdf8", backgroundColor: "#38bdf8", pointRadius: 5.5, pointHoverRadius: 7.5, tension: 0 },
          { label: "Op Margin %", data: q.map((r) => r.operatingMarginPct), borderColor: "#a78bfa", backgroundColor: "#a78bfa", pointRadius: 5.5, pointHoverRadius: 7.5, tension: 0 },
          { label: "Net Margin %", data: q.map((r) => r.netMarginPct), borderColor: "#34d399", backgroundColor: "#34d399", pointRadius: 5.5, pointHoverRadius: 7.5, tension: 0 },
        ],
      },
      options: { responsive: true, maintainAspectRatio: false, scales: commonScales, plugins: commonPlugins },
    });
  } else if (active === "dividends") {
    const divs = stock.annualDividends || [];
    state.chartInstance = new Chart(ctx, {
      type: "bar",
      data: {
        labels: divs.map((d) => String(d.year)),
        datasets: [
          { label: "Cash Dividend", data: divs.map((d) => d.cashDividend), backgroundColor: "#38bdf8" },
          { label: "Stock Dividend", data: divs.map((d) => d.stockDividend), backgroundColor: "#fbbf24" },
        ],
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        plugins: commonPlugins,
        scales: {
          x: { ...commonScales.x, stacked: true },
          y: { ...commonScales.y, stacked: true },
        },
      },
    });
  }
}

// ── Watchlist CRUD (Local SQLite REST or Firestore Web SDK) ──────────────────
function watchlistDocId(uid, symbol) {
  return `${uid}_${symbol}`;
}

async function toggleWatchlist(stock) {
  const user = await ensureSignedIn();
  if (!user) return;
  if (isLocalSqliteMode()) {
    try {
      if (state.watchlists.has(stock.symbol)) {
        const resp = await fetch(`/api/local/watchlists/${encodeURIComponent(stock.symbol)}`, { method: "DELETE" });
        if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
        showBanner(`Removed ${stock.symbol} ${stock.name} from your watchlist.`);
      } else {
        const now = new Date().toISOString();
        const resp = await fetch(`/api/local/watchlists/${encodeURIComponent(stock.symbol)}`, {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            stockName: stock.name || stock.symbol,
            thesis: "",
            createdAt: now,
          }),
        });
        if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
        showBanner(`Added ${stock.symbol} ${stock.name} to your watchlist.`);
      }
      await loadLocalUserData();
    } catch (err) {
      showBanner(`Watchlist update failed: ${err?.message || err}`, "error");
    }
    return;
  }

  const docId = watchlistDocId(user.uid, stock.symbol);
  const ref = doc(db, "watchlists", docId);
  try {
    if (state.watchlists.has(stock.symbol)) {
      await deleteDoc(ref);
      showBanner(`Removed ${stock.symbol} ${stock.name} from your watchlist.`);
    } else {
      const now = new Date().toISOString();
      await setDoc(ref, {
        ownerId: user.uid,
        symbol: stock.symbol,
        stockName: stock.name || stock.symbol,
        thesis: "",
        createdAt: now,
        updatedAt: now,
      });
      showBanner(`Added ${stock.symbol} ${stock.name} to your watchlist.`);
    }
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, `watchlists/${docId}`);
  }
}

if (els.detailWatchlistBtn) {
  els.detailWatchlistBtn.addEventListener("click", () => {
    const stock = state.stocks.find((s) => s.symbol === state.selectedSymbol);
    if (stock) toggleWatchlist(stock);
  });
}

// ── Screener Presets CRUD (Local SQLite REST or Firestore Web SDK) ───────────
function renderUserPresets() {
  els.userPresetsList.innerHTML = "";
  for (const p of state.presets) {
    const chip = document.createElement("button");
    chip.type = "button";
    chip.className = "chip";
    chip.textContent = p.name;
    chip.addEventListener("click", () => setFilters(p));

    const del = document.createElement("span");
    del.className = "chip-del";
    del.textContent = "×";
    del.title = "Delete preset";
    del.addEventListener("click", async (e) => {
      e.stopPropagation();
      if (isLocalSqliteMode()) {
        try {
          const resp = await fetch(`/api/local/presets/${encodeURIComponent(p.id)}`, { method: "DELETE" });
          if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
          await loadLocalUserData();
        } catch (err) {
          showBanner(`Failed to delete preset: ${err?.message || err}`, "error");
        }
        return;
      }
      try {
        await deleteDoc(doc(db, "screenerPresets", p.id));
      } catch (err) {
        handleFirestoreError(err, OperationType.DELETE, `screenerPresets/${p.id}`);
      }
    });
    chip.appendChild(del);
    els.userPresetsList.appendChild(chip);
  }
}

function setSavePresetOpen(open) {
  if (!els.savePresetForm || !els.savePresetToggleBtn) return;
  const isOpen = Boolean(open);
  els.savePresetForm.classList.toggle("hidden", !isOpen);
  els.savePresetToggleBtn.classList.toggle("hidden", isOpen);
  if (isOpen) {
    els.presetNameInput?.focus();
  } else if (els.presetNameInput) {
    els.presetNameInput.value = "";
  }
}

if (els.savePresetToggleBtn) {
  els.savePresetToggleBtn.addEventListener("click", () => setSavePresetOpen(true));
}
if (els.cancelSavePresetBtn) {
  els.cancelSavePresetBtn.addEventListener("click", () => setSavePresetOpen(false));
}

els.savePresetForm.addEventListener("submit", async (e) => {
  e.preventDefault();
  const name = els.presetNameInput.value.trim().slice(0, 60);
  if (!name) {
    showBanner("Please enter a preset name first.", "error");
    return;
  }
  const user = await ensureSignedIn();
  if (!user) return;

  const f = getCurrentFilters();
  const now = new Date().toISOString();
  const payload = {
    ownerId: user.uid,
    name,
    market: f.market,
    createdAt: now,
    updatedAt: now,
  };
  for (const key of ["maxPe", "maxPb", "minYield", "minRoe", "minRevYoy", "maxDebt"]) {
    if (f[key] !== null) payload[key] = f[key];
  }

  if (isLocalSqliteMode()) {
    try {
      const resp = await fetch("/api/local/presets", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...payload, rules: f.rules }),
      });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      setSavePresetOpen(false);
      await loadLocalUserData();
      showBanner(`Saved preset "${name}".`);
    } catch (err) {
      showBanner(`Failed to save preset: ${err?.message || err}`, "error");
    }
    return;
  }

  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 24) || "preset";
  const docId = `${user.uid}_${slug}_${Date.now().toString(36)}`;
  try {
    await setDoc(doc(db, "screenerPresets", docId), payload);
    if (f.rules.length) saveExtraPresetRules(docId, f.rules);
    setSavePresetOpen(false);
    showBanner(`Saved preset "${name}".`);
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, `screenerPresets/${docId}`);
  }
});

// ── Live Market Sync Actions (Backend API) ───────────────────────────────────
async function triggerSync(body, buttonEl, { iconOnly = false } = {}) {
  const user = await ensureSignedIn();
  if (!user) return;
  const origText = buttonEl.textContent;
  buttonEl.disabled = true;
  if (iconOnly) {
    buttonEl.classList.add("syncing");
  } else {
    buttonEl.textContent = "Syncing...";
  }
  try {
    const headers = { "Content-Type": "application/json" };
    if (!isLocalSqliteMode()) {
      const idToken = await user.getIdToken();
      headers.Authorization = `Bearer ${idToken}`;
    }
    const resp = await fetch("/api/sync", {
      method: "POST",
      headers,
      body: JSON.stringify(body),
    });
    const json = await resp.json();
    if (!resp.ok) {
      throw new Error(json.error || `HTTP ${resp.status}`);
    }
    if (json.stock) {
      state.selectedSymbol = json.stock.symbol;
      showBanner(`Synced live daily price, valuation & fundamentals for ${json.stock.symbol} ${json.stock.name}.`);
    } else if (Array.isArray(json.stocks)) {
      if (json.stocks.length) state.selectedSymbol = json.stocks[0].symbol;
      const syms = json.stocks.map((s) => s.symbol).join(", ");
      const failNote = json.failed?.length
        ? ` (failed: ${json.failed.map((f) => f.symbol).join(", ")})`
        : "";
      showBanner(`Synced ${json.stocks.length} stocks: ${syms}${failNote}.`);
    } else {
      showBanner(`Refreshed ${json.updatedCount ?? 0} tracked stocks with latest TWSE/TPEx quotes.`);
    }
    await loadStocks();
  } catch (err) {
    showBanner(`Sync failed: ${err?.message || err}`, "error");
  } finally {
    buttonEl.disabled = false;
    if (iconOnly) {
      buttonEl.classList.remove("syncing");
    } else {
      buttonEl.textContent = origText;
    }
  }
}

els.refreshMarketBtn.addEventListener("click", () => {
  triggerSync({ mode: "market" }, els.refreshMarketBtn);
});

els.syncCurrentBtn.addEventListener("click", () => {
  if (state.selectedSymbol) {
    triggerSync({ symbol: state.selectedSymbol }, els.syncCurrentBtn);
  }
});

// ── Event Wiring ─────────────────────────────────────────────────────────────
els.searchInput.addEventListener("input", applyFiltersAndRender);
els.searchInput.addEventListener("change", applyFiltersAndRender);

if (els.smartFilterInput) {
  els.smartFilterInput.addEventListener("input", applyFiltersAndRender);
  els.smartFilterInput.addEventListener("keydown", (e) => {
    if (e.isComposing) return;
    if (e.key === "Enter") {
      e.preventDefault();
      const parsed = parseSmartQuery(els.smartFilterInput.value);
      if (parsed.market) setMarketFilter(parsed.market);
      for (const r of parsed.rules) upsertFilterRule(r);
      if (parsed.rules.length || parsed.market) {
        els.smartFilterInput.value = parsed.textTerms.join(" ");
        applyFiltersAndRender();
      }
    } else if (e.key === "Backspace" && !els.smartFilterInput.value && state.filterRules.length) {
      state.filterRules.pop();
      applyFiltersAndRender();
    }
  });
}

if (els.marketSeg) {
  els.marketSeg.querySelectorAll(".seg-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      setMarketFilter(btn.dataset.market);
      applyFiltersAndRender();
    });
  });
}

function commitFilterBuilderRule() {
  if (!els.filterRuleValue) return;
  const raw = els.filterRuleValue.value.trim();
  const val = Number(raw);
  if (!raw || !Number.isFinite(val)) {
    els.filterRuleValue.focus();
    return;
  }
  upsertFilterRule({ field: state.builderMetric, op: state.builderOp, value: val });
  els.filterRuleValue.value = "";
  setFilterPopoverOpen(false);
  applyFiltersAndRender();
}

if (els.addFilterBtn && els.addFilterPopover) {
  els.addFilterBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    setFilterPopoverOpen(els.addFilterPopover.classList.contains("hidden"));
  });
  els.addFilterPopover.addEventListener("click", (e) => e.stopPropagation());
  if (els.filterOpGroup) {
    els.filterOpGroup.querySelectorAll(".op-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.builderOp = btn.dataset.op;
        renderFilterBuilder();
        els.filterRuleValue?.focus();
      });
    });
  }
  if (els.applyFilterRuleBtn) {
    els.applyFilterRuleBtn.addEventListener("click", commitFilterBuilderRule);
  }
  if (els.filterRuleValue) {
    els.filterRuleValue.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        commitFilterBuilderRule();
      }
    });
  }
  document.addEventListener("click", () => setFilterPopoverOpen(false));
}

document.querySelectorAll(".stock-table th.sortable").forEach((th) => {
  const btn = th.querySelector(".th-sort-btn");
  if (!btn) return;
  btn.addEventListener("click", () => {
    const field = th.dataset.sortField;
    const defaultDir = th.dataset.defaultDir || "desc";
    if (state.sortField === field) {
      state.sortDir = state.sortDir === "desc" ? "asc" : "desc";
    } else {
      state.sortField = field;
      state.sortDir = defaultDir;
    }
    applyFiltersAndRender();
  });
});
updateSortHeaders();

els.watchlistOnlyBtn.addEventListener("click", () => {
  state.watchlistOnly = !state.watchlistOnly;
  els.watchlistOnlyBtn.classList.toggle("active", state.watchlistOnly);
  applyFiltersAndRender();
});

els.resetFiltersBtn.addEventListener("click", () => {
  els.searchInput.value = "";
  if (els.smartFilterInput) els.smartFilterInput.value = "";
  state.watchlistOnly = false;
  els.watchlistOnlyBtn.classList.remove("active");
  setSavePresetOpen(false);
  setFilters({ market: "all", rules: [] });
});

els.builtInPresets.addEventListener("click", (e) => {
  const btn = e.target.closest("button[data-preset]");
  if (!btn) return;
  if (btn.dataset.preset === "tw50") {
    setFilters({
      market: "all",
      rules: [{ field: "symbolSet", values: TW50_SYMBOLS, label: "0050 (50)" }],
    });
  } else if (btn.dataset.preset === "fair-value") {
    setFilters({
      market: "all",
      rules: [{ field: "expRoeLowPct", op: ">=", valueField: "roe" }],
    });
  }
});

function setActiveChartTab(chartId) {
  document.querySelectorAll(".chart-tabs .tab[data-chart]").forEach((t) => {
    t.classList.toggle("active", t.dataset.chart === chartId);
  });
  state.activeChart = chartId;
  const stock = state.stocks.find((s) => s.symbol === state.selectedSymbol);
  if (stock) renderChart(stock);
}

document.querySelectorAll(".chart-tabs .tab[data-chart]").forEach((tab) => {
  tab.addEventListener("click", () => {
    setActiveChartTab(tab.dataset.chart);
  });
});

document.querySelectorAll("#dupontPeriodToggle .period-btn").forEach((btn) => {
  btn.addEventListener("click", () => {
    document.querySelectorAll("#dupontPeriodToggle .period-btn").forEach((b) => b.classList.remove("active"));
    btn.classList.add("active");
    state.dupontPeriod = btn.dataset.period;
    applyFiltersAndRender();
    const stock = state.stocks.find((s) => s.symbol === state.selectedSymbol);
    if (stock) {
      renderMetricTiles(stock);
      renderChart(stock);
    }
  });
});

document.querySelectorAll("#revenueModeToggle .period-btn").forEach((btn) => {
  btn.addEventListener("click", () => {
    document.querySelectorAll("#revenueModeToggle .period-btn").forEach((b) => b.classList.remove("active"));
    btn.classList.add("active");
    state.revenueMode = btn.dataset.revMode;
    const stock = state.stocks.find((s) => s.symbol === state.selectedSymbol);
    if (stock) renderChart(stock);
  });
});

document.querySelectorAll("#capitalModeToggle .period-btn").forEach((btn) => {
  btn.addEventListener("click", () => {
    document.querySelectorAll("#capitalModeToggle .period-btn").forEach((b) => b.classList.remove("active"));
    btn.classList.add("active");
    state.capitalMode = btn.dataset.capMode;
    const stock = state.stocks.find((s) => s.symbol === state.selectedSymbol);
    if (stock) renderChart(stock);
  });
});

document.querySelectorAll("#strategyModeToggle .period-btn").forEach((btn) => {
  btn.addEventListener("click", () => {
    document.querySelectorAll("#strategyModeToggle .period-btn").forEach((b) => b.classList.remove("active"));
    btn.classList.add("active");
    state.strategyMode = btn.dataset.stratMode;
    const stock = state.stocks.find((s) => s.symbol === state.selectedSymbol);
    if (stock) renderChart(stock);
  });
});

document.querySelectorAll("#dailyRangeToggle .period-btn").forEach((btn) => {
  btn.addEventListener("click", () => {
    document.querySelectorAll("#dailyRangeToggle .period-btn").forEach((b) => b.classList.remove("active"));
    btn.classList.add("active");
    state.dailyRange = btn.dataset.dailyRange;
    const stock = state.stocks.find((s) => s.symbol === state.selectedSymbol);
    if (stock) renderChart(stock);
  });
});

// ── Collapsible Left Results Sidebar ─────────────────────────────────────────
function setSidebarExpanded(expanded) {
  state.sidebarExpanded = Boolean(expanded);
  els.resultsSidebar.classList.toggle("expanded", state.sidebarExpanded);
  els.resultsSidebar.classList.toggle("collapsed", !state.sidebarExpanded);
  els.resultsToggleBtn.setAttribute("aria-expanded", String(state.sidebarExpanded));
  els.sidebarBackdrop.classList.toggle("hidden", !state.sidebarExpanded);
}

els.resultsToggleBtn.addEventListener("click", () => setSidebarExpanded(true));
els.resultsHeaderToggle.addEventListener("click", () => setSidebarExpanded(false));
els.resultsHeaderToggle.addEventListener("keydown", (e) => {
  if (e.target !== els.resultsHeaderToggle) return;
  if (e.key === "Enter" || e.key === " ") {
    e.preventDefault();
    setSidebarExpanded(false);
  }
});
els.resultsCollapseBtn.addEventListener("click", (e) => {
  e.stopPropagation();
  setSidebarExpanded(false);
});
const SIDEBAR_WIDTH_STORAGE_KEY = "stockcat.sidebarExpandedWidth";
const SIDEBAR_MIN_WIDTH = 520;

function clampSidebarWidth(width) {
  const maxAllowed = Math.max(SIDEBAR_MIN_WIDTH, window.innerWidth);
  const minAllowed = Math.min(SIDEBAR_MIN_WIDTH, maxAllowed);
  return Math.max(minAllowed, Math.min(maxAllowed, Math.round(width)));
}

function applySavedSidebarWidth() {
  try {
    const raw = Number(localStorage.getItem(SIDEBAR_WIDTH_STORAGE_KEY));
    if (Number.isFinite(raw) && raw > 0) {
      els.resultsSidebar.style.setProperty("--sidebar-expanded-w", `${clampSidebarWidth(raw)}px`);
    }
  } catch {
    // ignore storage errors
  }
}

applySavedSidebarWidth();

if (els.sidebarEdgeCollapse) {
  let dragStartX = 0;
  let dragStartWidth = 0;
  let didDrag = false;
  let suppressNextClick = false;

  els.sidebarEdgeCollapse.addEventListener("pointerdown", (e) => {
    if (e.button !== 0 || window.innerWidth <= 720) return;
    dragStartX = e.clientX;
    dragStartWidth = els.resultsSidebar.getBoundingClientRect().width;
    didDrag = false;
    els.sidebarEdgeCollapse.setPointerCapture(e.pointerId);
    els.resultsSidebar.classList.add("resizing");

    const onMove = (ev) => {
      const dx = ev.clientX - dragStartX;
      if (Math.abs(dx) >= 4) didDrag = true;
      if (!didDrag) return;
      const nextWidth = clampSidebarWidth(dragStartWidth + dx);
      els.resultsSidebar.style.setProperty("--sidebar-expanded-w", `${nextWidth}px`);
    };

    const onEnd = (ev) => {
      els.sidebarEdgeCollapse.removeEventListener("pointermove", onMove);
      els.sidebarEdgeCollapse.removeEventListener("pointerup", onEnd);
      els.sidebarEdgeCollapse.removeEventListener("pointercancel", onEnd);
      els.resultsSidebar.classList.remove("resizing");
      if (els.sidebarEdgeCollapse.hasPointerCapture(ev.pointerId)) {
        els.sidebarEdgeCollapse.releasePointerCapture(ev.pointerId);
      }
      if (didDrag) {
        suppressNextClick = true;
        const finalWidth = Math.round(els.resultsSidebar.getBoundingClientRect().width);
        try {
          localStorage.setItem(SIDEBAR_WIDTH_STORAGE_KEY, String(finalWidth));
        } catch {
          // ignore storage errors
        }
      }
    };

    els.sidebarEdgeCollapse.addEventListener("pointermove", onMove);
    els.sidebarEdgeCollapse.addEventListener("pointerup", onEnd);
    els.sidebarEdgeCollapse.addEventListener("pointercancel", onEnd);
  });

  els.sidebarEdgeCollapse.addEventListener("click", () => {
    if (suppressNextClick) {
      suppressNextClick = false;
      return;
    }
    setSidebarExpanded(false);
  });

  els.sidebarEdgeCollapse.addEventListener("dblclick", (e) => {
    e.preventDefault();
    els.resultsSidebar.style.removeProperty("--sidebar-expanded-w");
    try {
      localStorage.removeItem(SIDEBAR_WIDTH_STORAGE_KEY);
    } catch {
      // ignore storage errors
    }
  });
}
if (els.sidebarMobileCloseBtn) {
  els.sidebarMobileCloseBtn.addEventListener("click", () => setSidebarExpanded(false));
}
if (els.pinSidebarBtn) {
  els.pinSidebarBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    state.sidebarPinned = !state.sidebarPinned;
    els.pinSidebarBtn.classList.toggle("active", state.sidebarPinned);
    els.pinSidebarBtn.setAttribute("aria-pressed", String(state.sidebarPinned));
  });
}
els.sidebarBackdrop.addEventListener("click", () => setSidebarExpanded(false));

function isEditableTarget(el) {
  if (!el) return false;
  const tag = el.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || el.isContentEditable;
}

function selectRelativeStock(delta) {
  if (!state.filtered.length) return;
  const idx = state.filtered.findIndex((s) => s.symbol === state.selectedSymbol);
  const nextIdx =
    idx < 0 ? 0 : (idx + delta + state.filtered.length) % state.filtered.length;
  state.selectedSymbol = state.filtered[nextIdx].symbol;
  renderTable();
  renderDetail();
  const activeBtn = els.compactStockList?.querySelector(".compact-stock-btn.selected");
  if (activeBtn) activeBtn.scrollIntoView({ block: "nearest" });
}

document.addEventListener("keydown", (e) => {
  if (e.isComposing) return;

  // Cmd+\ (macOS) or Ctrl+\ (Win/Linux): toggle left sidebar from anywhere
  if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && e.key === "\\") {
    e.preventDefault();
    setSidebarExpanded(!state.sidebarExpanded);
    return;
  }

  // Option+Down / Option+Up: step through stocks in the left sidebar from anywhere
  if (e.altKey && !e.metaKey && !e.ctrlKey && (e.key === "ArrowDown" || e.key === "ArrowUp")) {
    e.preventDefault();
    selectRelativeStock(e.key === "ArrowDown" ? 1 : -1);
    return;
  }

  if (e.key === "Escape") {
    if (els.addFilterPopover && !els.addFilterPopover.classList.contains("hidden")) {
      setFilterPopoverOpen(false);
    } else if (els.savePresetForm && !els.savePresetForm.classList.contains("hidden")) {
      setSavePresetOpen(false);
    } else if (state.sidebarExpanded) {
      setSidebarExpanded(false);
    } else if (isEditableTarget(document.activeElement)) {
      document.activeElement.blur();
    }
    return;
  }

  // Single-key shortcuts (inactive while typing in inputs/forms)
  if (e.metaKey || e.ctrlKey || e.altKey || isEditableTarget(e.target)) return;

  if (e.key === "[") {
    e.preventDefault();
    setSidebarExpanded(!state.sidebarExpanded);
  } else if (e.key === "j") {
    e.preventDefault();
    selectRelativeStock(1);
  } else if (e.key === "k") {
    e.preventDefault();
    selectRelativeStock(-1);
  } else if (e.key === "/") {
    e.preventDefault();
    els.searchInput.focus();
    els.searchInput.select();
  }
});
els.searchInput.addEventListener("input", () => {
  if (els.searchInput.value.trim() && !state.sidebarExpanded) {
    setSidebarExpanded(true);
  }
});

els.detailChartCanvas.addEventListener("mouseleave", hideLegendTip);

// Boot
async function initApp() {
  setSidebarExpanded(false);

  let cfg = null;
  try {
    const resp = await fetch("/api/config");
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    cfg = await resp.json();
  } catch (err) {
    console.error("Failed to load /api/config:", err);
  }

  state.storageMode = cfg?.storageMode === "sqlite" ? "sqlite" : "firestore";
  state.requireAuth = Boolean(cfg?.requireAuth);

  if (state.storageMode === "sqlite") {
    state.user = { uid: "local", displayName: "Local SQLite" };
    renderAuthArea();
    const stocksPromise = loadStocks().then(() => schedulePartialStocksRefresh(0));
    await Promise.all([loadLocalUserData(), stocksPromise]);
    return;
  }

  if (state.requireAuth) {
    setAuthGate({
      visible: true,
      message: "Checking sign-in status...",
    });
    if (cfg?.firebaseConfig) {
      initFirebaseBackend(cfg.firebaseConfig);
    } else {
      setAuthGate({
        visible: true,
        error: "Firebase Auth configuration is missing on the server.",
      });
    }
    renderAuthArea();
    return;
  }

  const stocksPromise = loadStocks().then(() => schedulePartialStocksRefresh(0));
  if (cfg?.firebaseConfig) {
    initFirebaseBackend(cfg.firebaseConfig);
  }
  renderAuthArea();
  await stocksPromise;
}

function syncTopbarHeight() {
  const topbar = document.querySelector(".topbar");
  if (!topbar) return;
  const apply = () => {
    const h = Math.ceil(topbar.getBoundingClientRect().height);
    if (h > 0) document.documentElement.style.setProperty("--topbar-h", `${h}px`);
  };
  apply();
  if (typeof ResizeObserver === "function") {
    const ro = new ResizeObserver(apply);
    ro.observe(topbar);
  } else {
    window.addEventListener("resize", apply);
  }
}

syncTopbarHeight();
initApp();
