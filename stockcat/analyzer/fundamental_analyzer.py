from __future__ import annotations

import datetime
from collections import defaultdict
from dataclasses import asdict, dataclass, field
from typing import Any

from stockcat.database.database import Database

# Canonical metric -> ordered list of Chinese/English account name aliases
# covering FinMind v4 (origin_name & type), TWSE/TPEx OpenAPI, and legacy MOPS.
INCOME_STATEMENT_ALIASES: dict[str, tuple[str, ...]] = {
    "revenue": (
        "營業收入合計",
        "營業收入",
        "營業收入淨額",
        "淨收益",
        "收益",
        "Revenue",
    ),
    "gross_profit": (
        "營業毛利（毛損）淨額",
        "營業毛利（毛損）",
        "營業毛利(毛損)淨額",
        "營業毛利",
        "GrossProfit",
    ),
    "operating_income": (
        "營業利益（損失）",
        "營業利益(損失)",
        "營業利益",
        "OperatingIncome",
    ),
    "net_income": (
        "本期淨利（淨損）",
        "本期淨利(淨損)",
        "歸屬於母公司業主之淨利（損）",
        "稅後淨利",
        "IncomeAfterTaxes",
    ),
    "eps": (
        "基本每股盈餘（元）",
        "基本每股盈餘(元)",
        "基本每股盈餘",
        "EPS",
    ),
}

BALANCE_SHEET_ALIASES: dict[str, tuple[str, ...]] = {
    "total_assets": (
        "資產總計",
        "資產總額",
        "TotalAssets",
    ),
    "total_liabilities": (
        "負債總計",
        "負債總額",
        "TotalLiabilities",
    ),
    "total_equity": (
        "權益總計",
        "權益總額",
        "歸屬於母公司業主之權益合計",
        "股東權益總計",
        "Equity",
    ),
    "current_assets": (
        "流動資產合計",
        "流動資產",
        "CurrentAssets",
    ),
    "current_liabilities": (
        "流動負債合計",
        "流動負債",
        "CurrentLiabilities",
    ),
}

CASH_FLOW_ALIASES: dict[str, tuple[str, ...]] = {
    "operating_cash_flow": (
        "營業活動之淨現金流入（流出）",
        "營業活動之淨現金流入(流出)",
        "營業活動之淨現金流入",
        "CashFlowsFromOperatingActivities",
    ),
    "capex": (
        "取得不動產、廠房及設備",
        "購置不動產、廠房及設備",
        "PropertyAndPlantAndEquipment",
    ),
    "investing_cash_flow": (
        "投資活動之淨現金流入（流出）",
        "投資活動之淨現金流入(流出)",
        "CashProvidedByInvestingActivities",
    ),
    "financing_cash_flow": (
        "籌資活動之淨現金流入（流出）",
        "籌資活動之淨現金流入(流出)",
        "CashProvidedByFinancingActivities",
    ),
}

REVENUE_ALIASES: tuple[str, ...] = ("當月營收", "本月")

SCREEN_SORT_FIELDS = (
    "stock_symbol",
    "close_price",
    "pe_ratio",
    "pb_ratio",
    "dividend_yield_pct",
    "revenue_yoy_pct",
    "revenue_mom_pct",
    "revenue_ytd_yoy_pct",
    "gross_margin_pct",
    "operating_margin_pct",
    "net_margin_pct",
    "roe_pct",
    "roa_pct",
    "debt_ratio_pct",
    "ttm_eps",
    "free_cash_flow",
    "latest_cash_dividend",
    "latest_total_dividend",
    "dividend_streak_years",
)


def _pct_change(current: float | None, previous: float | None) -> float | None:
    if current is None or previous is None or previous == 0:
        return None
    return round((current - previous) / abs(previous) * 100.0, 2)


def _ratio_pct(numerator: float | None, denominator: float | None) -> float | None:
    if numerator is None or denominator is None or denominator == 0:
        return None
    return round(numerator / denominator * 100.0, 2)


def _deduplicate_eav_rows(rows: list[dict[str, Any]]) -> dict[datetime.date, dict[str, float | None]]:
    """Collapse EAV rows to the latest release_date per (stmt_date, account)."""
    latest_by_key: dict[tuple[datetime.date, str], tuple[datetime.date, float | None]] = {}
    for row in rows:
        stmt_date = row.get("stmt_date")
        account = str(row.get("account", "")).strip()
        if stmt_date is None or not account:
            continue
        release_date = row.get("release_date") or datetime.date.min
        key = (stmt_date, account)
        existing = latest_by_key.get(key)
        if existing is None or release_date >= existing[0]:
            latest_by_key[key] = (release_date, row.get("value"))

    by_date: dict[datetime.date, dict[str, float | None]] = defaultdict(dict)
    for (stmt_date, account), (_rel, val) in latest_by_key.items():
        by_date[stmt_date][account] = val
    return dict(by_date)


def _extract_metric(accounts: dict[str, float | None], aliases: tuple[str, ...]) -> float | None:
    for alias in aliases:
        if alias in accounts and accounts[alias] is not None:
            return float(accounts[alias])
    return None


@dataclass
class RevenueSummary:
    latest_date: datetime.date | None = None
    latest_revenue: float | None = None
    mom_pct: float | None = None
    yoy_pct: float | None = None
    ytd_revenue: float | None = None
    ytd_yoy_pct: float | None = None
    history: list[dict[str, Any]] = field(default_factory=list)


@dataclass
class FinancialSummary:
    latest_quarter: datetime.date | None = None
    gross_margin_pct: float | None = None
    operating_margin_pct: float | None = None
    net_margin_pct: float | None = None
    ttm_revenue: float | None = None
    ttm_net_income: float | None = None
    ttm_eps: float | None = None
    total_assets: float | None = None
    total_liabilities: float | None = None
    total_equity: float | None = None
    debt_ratio_pct: float | None = None
    debt_to_equity_pct: float | None = None
    current_ratio: float | None = None
    roe_pct: float | None = None
    roa_pct: float | None = None
    quarters: list[dict[str, Any]] = field(default_factory=list)


@dataclass
class CashFlowSummary:
    latest_quarter: datetime.date | None = None
    operating_cash_flow: float | None = None
    capex: float | None = None
    free_cash_flow: float | None = None
    investing_cash_flow: float | None = None
    financing_cash_flow: float | None = None
    ocf_to_net_income: float | None = None
    quarters: list[dict[str, Any]] = field(default_factory=list)


@dataclass
class DividendSummary:
    latest_year: int | None = None
    latest_cash_dividend: float | None = None
    latest_stock_dividend: float | None = None
    latest_total_dividend: float | None = None
    consecutive_cash_years: int = 0
    annual_history: list[dict[str, Any]] = field(default_factory=list)


@dataclass
class PriceValuationSummary:
    latest_trade_date: datetime.date | None = None
    close_price: float | None = None
    spread: float | None = None
    pe_ratio: float | None = None
    pb_ratio: float | None = None
    dividend_yield_pct: float | None = None
    return_1m_pct: float | None = None
    return_3m_pct: float | None = None
    high_52w: float | None = None
    low_52w: float | None = None


@dataclass
class DupontSummary:
    quarterly: list[dict[str, Any]] = field(default_factory=list)
    yearly: list[dict[str, Any]] = field(default_factory=list)


@dataclass
class StockReport:
    stock_symbol: str
    stock_name: str | None = None
    market_category: str | None = None
    industry_category: str | None = None
    listing_date: datetime.date | None = None
    market: PriceValuationSummary = field(default_factory=PriceValuationSummary)
    revenue: RevenueSummary = field(default_factory=RevenueSummary)
    financials: FinancialSummary = field(default_factory=FinancialSummary)
    dupont: DupontSummary = field(default_factory=DupontSummary)
    cash_flow: CashFlowSummary = field(default_factory=CashFlowSummary)
    dividends: DividendSummary = field(default_factory=DividendSummary)

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


@dataclass
class ScreenResult:
    stock_symbol: str
    stock_name: str | None = None
    market_category: str | None = None
    industry_category: str | None = None
    close_price: float | None = None
    pe_ratio: float | None = None
    pb_ratio: float | None = None
    dividend_yield_pct: float | None = None
    revenue_yoy_pct: float | None = None
    revenue_mom_pct: float | None = None
    revenue_ytd_yoy_pct: float | None = None
    gross_margin_pct: float | None = None
    operating_margin_pct: float | None = None
    net_margin_pct: float | None = None
    roe_pct: float | None = None
    roa_pct: float | None = None
    debt_ratio_pct: float | None = None
    ttm_eps: float | None = None
    free_cash_flow: float | None = None
    latest_cash_dividend: float | None = None
    latest_total_dividend: float | None = None
    dividend_streak_years: int = 0

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


class FundamentalAnalyzer:
    """Computes fundamental financial metrics, reports, and screens from StockCat's DB."""

    def __init__(
        self,
        *,
        database: Database | None = None,
        database_url: str | None = None,
    ) -> None:
        self._owns_db = database is None
        self.database = database or Database(database_url)

    def close(self) -> None:
        if self._owns_db:
            self.database.close()

    def __enter__(self) -> FundamentalAnalyzer:
        return self

    def __exit__(self, exc_type: Any, exc: Any, tb: Any) -> None:
        self.close()

    def analyze_revenue(self, stock_symbol: str, *, months: int = 12) -> RevenueSummary:
        rows = self.database.query_eav("operating_revenue", stock_symbol=stock_symbol)
        by_date = _deduplicate_eav_rows(rows)
        monthly: dict[tuple[int, int], tuple[datetime.date, float]] = {}
        for dt, accounts in by_date.items():
            val = _extract_metric(accounts, REVENUE_ALIASES)
            if val is not None:
                monthly[(dt.year, dt.month)] = (dt, val)

        if not monthly:
            return RevenueSummary()

        sorted_keys = sorted(monthly.keys())
        latest_year, latest_month = sorted_keys[-1]
        latest_date, latest_val = monthly[(latest_year, latest_month)]

        prev_ym = (latest_year - 1, 12) if latest_month == 1 else (latest_year, latest_month - 1)
        prev_val = monthly[prev_ym][1] if prev_ym in monthly else None

        yoy_ym = (latest_year - 1, latest_month)
        yoy_val = monthly[yoy_ym][1] if yoy_ym in monthly else None

        ytd_months = [(latest_year, m) for m in range(1, latest_month + 1) if (latest_year, m) in monthly]
        ytd_revenue = sum(monthly[k][1] for k in ytd_months) if len(ytd_months) == latest_month else None

        prev_ytd_months = [
            (latest_year - 1, m) for m in range(1, latest_month + 1) if (latest_year - 1, m) in monthly
        ]
        prev_ytd_revenue = (
            sum(monthly[k][1] for k in prev_ytd_months) if len(prev_ytd_months) == latest_month else None
        )

        history: list[dict[str, Any]] = []
        for year, month in sorted_keys[-months:][::-1]:
            dt, rev = monthly[(year, month)]
            prior_m = (year - 1, 12) if month == 1 else (year, month - 1)
            prior_y = (year - 1, month)
            history.append(
                {
                    "stmt_date": dt,
                    "revenue": rev,
                    "mom_pct": _pct_change(rev, monthly[prior_m][1] if prior_m in monthly else None),
                    "yoy_pct": _pct_change(rev, monthly[prior_y][1] if prior_y in monthly else None),
                }
            )

        return RevenueSummary(
            latest_date=latest_date,
            latest_revenue=latest_val,
            mom_pct=_pct_change(latest_val, prev_val),
            yoy_pct=_pct_change(latest_val, yoy_val),
            ytd_revenue=ytd_revenue,
            ytd_yoy_pct=_pct_change(ytd_revenue, prev_ytd_revenue),
            history=history,
        )

    def analyze_financials(self, stock_symbol: str, *, quarters: int = 8) -> FinancialSummary:
        inc_rows = self.database.query_eav("income_statement", stock_symbol=stock_symbol)
        bs_rows = self.database.query_eav("balance_sheet", stock_symbol=stock_symbol)

        inc_by_date = _deduplicate_eav_rows(inc_rows)
        bs_by_date = _deduplicate_eav_rows(bs_rows)

        inc_dates = sorted(inc_by_date.keys())
        bs_dates = sorted(bs_by_date.keys())

        if not inc_dates and not bs_dates:
            return FinancialSummary()

        quarter_records: list[dict[str, Any]] = []
        for dt in inc_dates:
            acc = inc_by_date[dt]
            rev = _extract_metric(acc, INCOME_STATEMENT_ALIASES["revenue"])
            gp = _extract_metric(acc, INCOME_STATEMENT_ALIASES["gross_profit"])
            op = _extract_metric(acc, INCOME_STATEMENT_ALIASES["operating_income"])
            ni = _extract_metric(acc, INCOME_STATEMENT_ALIASES["net_income"])
            eps = _extract_metric(acc, INCOME_STATEMENT_ALIASES["eps"])
            quarter_records.append(
                {
                    "stmt_date": dt,
                    "revenue": rev,
                    "gross_profit": gp,
                    "operating_income": op,
                    "net_income": ni,
                    "eps": eps,
                    "gross_margin_pct": _ratio_pct(gp, rev),
                    "operating_margin_pct": _ratio_pct(op, rev),
                    "net_margin_pct": _ratio_pct(ni, rev),
                }
            )

        latest_inc = quarter_records[-1] if quarter_records else None
        latest_bs_date = bs_dates[-1] if bs_dates else None
        latest_bs = bs_by_date[latest_bs_date] if latest_bs_date else {}

        total_assets = _extract_metric(latest_bs, BALANCE_SHEET_ALIASES["total_assets"])
        total_liabilities = _extract_metric(latest_bs, BALANCE_SHEET_ALIASES["total_liabilities"])
        total_equity = _extract_metric(latest_bs, BALANCE_SHEET_ALIASES["total_equity"])
        current_assets = _extract_metric(latest_bs, BALANCE_SHEET_ALIASES["current_assets"])
        current_liabilities = _extract_metric(latest_bs, BALANCE_SHEET_ALIASES["current_liabilities"])

        current_ratio = (
            round(current_assets / current_liabilities, 2)
            if current_assets is not None and current_liabilities not in (None, 0)
            else None
        )

        # Compute TTM figures when 4 recent quarterly records exist
        ttm_revenue: float | None = None
        ttm_net_income: float | None = None
        ttm_eps: float | None = None
        if len(quarter_records) >= 4:
            recent4 = quarter_records[-4:]
            revs = [q["revenue"] for q in recent4 if q["revenue"] is not None]
            nis = [q["net_income"] for q in recent4 if q["net_income"] is not None]
            eps_list = [q["eps"] for q in recent4 if q["eps"] is not None]
            if len(revs) == 4:
                ttm_revenue = sum(revs)
            if len(nis) == 4:
                ttm_net_income = sum(nis)
            if len(eps_list) == 4:
                ttm_eps = round(sum(eps_list), 2)

        # Average equity / assets for ROE & ROA when prior-year BS exists; else latest snapshot
        avg_equity = total_equity
        avg_assets = total_assets
        if len(bs_dates) >= 5:
            prior_bs = bs_by_date[bs_dates[-5]]
            prior_eq = _extract_metric(prior_bs, BALANCE_SHEET_ALIASES["total_equity"])
            prior_as = _extract_metric(prior_bs, BALANCE_SHEET_ALIASES["total_assets"])
            if total_equity is not None and prior_eq is not None:
                avg_equity = (total_equity + prior_eq) / 2.0
            if total_assets is not None and prior_as is not None:
                avg_assets = (total_assets + prior_as) / 2.0

        roe_pct = _ratio_pct(ttm_net_income, avg_equity)
        roa_pct = _ratio_pct(ttm_net_income, avg_assets)

        latest_quarter = latest_inc["stmt_date"] if latest_inc else latest_bs_date

        return FinancialSummary(
            latest_quarter=latest_quarter,
            gross_margin_pct=latest_inc["gross_margin_pct"] if latest_inc else None,
            operating_margin_pct=latest_inc["operating_margin_pct"] if latest_inc else None,
            net_margin_pct=latest_inc["net_margin_pct"] if latest_inc else None,
            ttm_revenue=ttm_revenue,
            ttm_net_income=ttm_net_income,
            ttm_eps=ttm_eps,
            total_assets=total_assets,
            total_liabilities=total_liabilities,
            total_equity=total_equity,
            debt_ratio_pct=_ratio_pct(total_liabilities, total_assets),
            debt_to_equity_pct=_ratio_pct(total_liabilities, total_equity),
            current_ratio=current_ratio,
            roe_pct=roe_pct,
            roa_pct=roa_pct,
            quarters=quarter_records[-quarters:][::-1],
        )

    def analyze_cash_flow(self, stock_symbol: str, *, quarters: int = 8) -> CashFlowSummary:
        cf_rows = self.database.query_eav("cash_flow", stock_symbol=stock_symbol)
        cf_by_date = _deduplicate_eav_rows(cf_rows)
        if not cf_by_date:
            return CashFlowSummary()

        inc_rows = self.database.query_eav("income_statement", stock_symbol=stock_symbol)
        inc_by_date = _deduplicate_eav_rows(inc_rows)

        cf_dates = sorted(cf_by_date.keys())
        records: list[dict[str, Any]] = []
        for dt in cf_dates:
            acc = cf_by_date[dt]
            ocf = _extract_metric(acc, CASH_FLOW_ALIASES["operating_cash_flow"])
            capex = _extract_metric(acc, CASH_FLOW_ALIASES["capex"])
            inv = _extract_metric(acc, CASH_FLOW_ALIASES["investing_cash_flow"])
            fin = _extract_metric(acc, CASH_FLOW_ALIASES["financing_cash_flow"])
            fcf = (ocf - abs(capex)) if (ocf is not None and capex is not None) else None
            records.append(
                {
                    "stmt_date": dt,
                    "operating_cash_flow": ocf,
                    "capex": capex,
                    "free_cash_flow": fcf,
                    "investing_cash_flow": inv,
                    "financing_cash_flow": fin,
                }
            )

        latest = records[-1]
        latest_dt = latest["stmt_date"]

        # Compare YTD OCF against sum of single-quarter net incomes in the same calendar year
        same_year_nis = [
            _extract_metric(inc_by_date[d], INCOME_STATEMENT_ALIASES["net_income"])
            for d in sorted(inc_by_date)
            if d.year == latest_dt.year and d <= latest_dt
        ]
        valid_nis = [v for v in same_year_nis if v is not None]
        ytd_ni = sum(valid_nis) if valid_nis else None
        ocf_to_ni = (
            round(latest["operating_cash_flow"] / ytd_ni, 2)
            if latest["operating_cash_flow"] is not None and ytd_ni not in (None, 0)
            else None
        )

        return CashFlowSummary(
            latest_quarter=latest_dt,
            operating_cash_flow=latest["operating_cash_flow"],
            capex=latest["capex"],
            free_cash_flow=latest["free_cash_flow"],
            investing_cash_flow=latest["investing_cash_flow"],
            financing_cash_flow=latest["financing_cash_flow"],
            ocf_to_net_income=ocf_to_ni,
            quarters=records[-quarters:][::-1],
        )

    def analyze_dividends(self, stock_symbol: str, *, years: int = 5) -> DividendSummary:
        div_rows = self.database.query_eav("dividend_policy", stock_symbol=stock_symbol)
        div_by_date = _deduplicate_eav_rows(div_rows)
        if not div_by_date:
            return DividendSummary()

        by_year: dict[int, dict[str, Any]] = {}
        for dt, acc in sorted(div_by_date.items()):
            year = dt.year
            bucket = by_year.setdefault(
                year,
                {"year": year, "cash_dividend": 0.0, "stock_dividend": 0.0, "payout_count": 0},
            )
            cash = acc.get("現金股利") or 0.0
            stock_e = acc.get("盈餘配股") or 0.0
            stock_s = acc.get("公積配股") or 0.0
            bucket["cash_dividend"] = round(bucket["cash_dividend"] + float(cash), 4)
            bucket["stock_dividend"] = round(bucket["stock_dividend"] + float(stock_e) + float(stock_s), 4)
            if cash > 0 or stock_e > 0 or stock_s > 0:
                bucket["payout_count"] += 1

        sorted_years = sorted(by_year.keys())
        for y in sorted_years:
            b = by_year[y]
            b["total_dividend"] = round(b["cash_dividend"] + b["stock_dividend"], 4)

        latest_year = sorted_years[-1]
        latest = by_year[latest_year]

        # Count consecutive years with positive cash dividend ending at latest_year
        streak = 0
        expected_year = latest_year
        while expected_year in by_year and by_year[expected_year]["cash_dividend"] > 0:
            streak += 1
            expected_year -= 1

        return DividendSummary(
            latest_year=latest_year,
            latest_cash_dividend=latest["cash_dividend"],
            latest_stock_dividend=latest["stock_dividend"],
            latest_total_dividend=latest["total_dividend"],
            consecutive_cash_years=streak,
            annual_history=[by_year[y] for y in sorted_years[-years:][::-1]],
        )

    def analyze_market_valuation(self, stock_symbol: str) -> PriceValuationSummary:
        weekly_rows = self.database.query_weekly_price(stock_symbol, limit=60)
        daily_rows = self.database.query_daily_price(stock_symbol, limit=260)
        val_rows = self.database.query_valuation(stock_symbol, limit=1)

        # Ignore suspended / zero-trade rows (FinMind emits close=0 on halted days)
        valid_weekly = [
            r
            for r in weekly_rows
            if r.get("trade_date") is not None
            and r.get("close_price") is not None
            and float(r["close_price"]) > 0
        ]
        valid_daily = [
            r
            for r in daily_rows
            if r.get("trade_date") is not None
            and r.get("close_price") is not None
            and float(r["close_price"]) > 0
        ]

        if valid_weekly and valid_daily:
            valid_prices = (
                valid_weekly
                if valid_weekly[0]["trade_date"] > valid_daily[0]["trade_date"]
                else valid_daily
            )
        else:
            valid_prices = valid_weekly or valid_daily

        latest_trade_date: datetime.date | None = None
        close_price: float | None = None
        spread: float | None = None
        return_1m_pct: float | None = None
        return_3m_pct: float | None = None
        high_52w: float | None = None
        low_52w: float | None = None

        if valid_prices:
            latest = valid_prices[0]
            latest_trade_date = latest["trade_date"]
            close_price = float(latest["close_price"])
            spread = float(latest["spread"]) if latest.get("spread") is not None else None

            cutoff_52w = latest_trade_date - datetime.timedelta(days=365)
            window_52w = [r for r in valid_prices if r["trade_date"] >= cutoff_52w]
            if window_52w:
                highs = [
                    float(r["high_price"])
                    if r.get("high_price") is not None and float(r["high_price"]) > 0
                    else float(r["close_price"])
                    for r in window_52w
                ]
                lows = [
                    float(r["low_price"])
                    if r.get("low_price") is not None and float(r["low_price"]) > 0
                    else float(r["close_price"])
                    for r in window_52w
                ]
                high_52w = max(highs)
                low_52w = min(lows)

            cutoff_1m = latest_trade_date - datetime.timedelta(days=30)
            prior_1m = next((r for r in valid_prices if r["trade_date"] <= cutoff_1m), None)
            if prior_1m is not None:
                return_1m_pct = _pct_change(close_price, float(prior_1m["close_price"]))

            cutoff_3m = latest_trade_date - datetime.timedelta(days=90)
            prior_3m = next((r for r in valid_prices if r["trade_date"] <= cutoff_3m), None)
            if prior_3m is not None:
                return_3m_pct = _pct_change(close_price, float(prior_3m["close_price"]))

        pe_ratio: float | None = None
        pb_ratio: float | None = None
        dividend_yield_pct: float | None = None
        if val_rows:
            latest_val = val_rows[0]
            if latest_trade_date is None and latest_val.get("trade_date") is not None:
                latest_trade_date = latest_val["trade_date"]
            pe_ratio = float(latest_val["pe_ratio"]) if latest_val.get("pe_ratio") is not None else None
            pb_ratio = float(latest_val["pb_ratio"]) if latest_val.get("pb_ratio") is not None else None
            dividend_yield_pct = (
                float(latest_val["dividend_yield"])
                if latest_val.get("dividend_yield") is not None
                else None
            )

        return PriceValuationSummary(
            latest_trade_date=latest_trade_date,
            close_price=close_price,
            spread=spread,
            pe_ratio=pe_ratio,
            pb_ratio=pb_ratio,
            dividend_yield_pct=dividend_yield_pct,
            return_1m_pct=return_1m_pct,
            return_3m_pct=return_3m_pct,
            high_52w=high_52w,
            low_52w=low_52w,
        )

    def analyze_dupont(
        self,
        stock_symbol: str,
        *,
        quarters: int = 8,
        years: int = 5,
    ) -> DupontSummary:
        """Compute quarterly and annual DuPont decomposition (ROE = ROS * ATO/100 * EM)."""
        inc_rows = self.database.query_eav("income_statement", stock_symbol=stock_symbol)
        bs_rows = self.database.query_eav("balance_sheet", stock_symbol=stock_symbol)
        inc_by_date = _deduplicate_eav_rows(inc_rows)
        bs_by_date = _deduplicate_eav_rows(bs_rows)

        def _compute_point(
            dt: datetime.date,
            rev: float | None,
            ni: float | None,
            assets: float | None,
            equity: float | None,
        ) -> dict[str, Any] | None:
            if (
                rev in (None, 0)
                or ni is None
                or assets in (None, 0)
                or equity in (None, 0)
            ):
                return None
            return {
                "date": dt,
                "roe": round(ni / equity * 100.0, 2),
                "roa": round(ni / assets * 100.0, 2),
                "ros": round(ni / rev * 100.0, 2),
                "ato": round(rev / assets * 100.0, 2),
                "equity_multiplier": round(assets / equity, 2),
            }

        quarterly_points: list[dict[str, Any]] = []
        by_year: dict[int, list[tuple[datetime.date, float, float]]] = defaultdict(list)

        for dt in sorted(inc_by_date.keys()):
            inc = inc_by_date[dt]
            rev = _extract_metric(inc, INCOME_STATEMENT_ALIASES["revenue"])
            ni = _extract_metric(inc, INCOME_STATEMENT_ALIASES["net_income"])
            if rev is not None and ni is not None:
                by_year[dt.year].append((dt, rev, ni))

            bs = bs_by_date.get(dt)
            if not bs:
                continue
            assets = _extract_metric(bs, BALANCE_SHEET_ALIASES["total_assets"])
            equity = _extract_metric(bs, BALANCE_SHEET_ALIASES["total_equity"])
            pt = _compute_point(dt, rev, ni, assets, equity)
            if pt is not None:
                quarterly_points.append(pt)

        bs_by_year: dict[int, tuple[datetime.date, dict[str, float | None]]] = {}
        for dt in sorted(bs_by_date.keys()):
            bs_by_year[dt.year] = (dt, bs_by_date[dt])

        yearly_points: list[dict[str, Any]] = []
        for year in sorted(by_year.keys()):
            year_qs = by_year[year]
            if len(year_qs) < 4 or year not in bs_by_year:
                continue
            bs_dt, bs = bs_by_year[year]
            total_rev = sum(q[1] for q in year_qs)
            total_ni = sum(q[2] for q in year_qs)
            assets = _extract_metric(bs, BALANCE_SHEET_ALIASES["total_assets"])
            equity = _extract_metric(bs, BALANCE_SHEET_ALIASES["total_equity"])
            pt = _compute_point(bs_dt, total_rev, total_ni, assets, equity)
            if pt is not None:
                yearly_points.append(pt)

        return DupontSummary(
            quarterly=quarterly_points[-quarters:],
            yearly=yearly_points[-years:],
        )

    def build_report(
        self,
        stock_symbol: str,
        *,
        months: int = 12,
        quarters: int = 8,
        years: int = 5,
    ) -> StockReport:
        profile = self.database.get_stock_profile(stock_symbol) or {}
        return StockReport(
            stock_symbol=stock_symbol,
            stock_name=profile.get("stock_name"),
            market_category=profile.get("market_category"),
            industry_category=profile.get("industry_category"),
            listing_date=profile.get("listing_date"),
            market=self.analyze_market_valuation(stock_symbol),
            revenue=self.analyze_revenue(stock_symbol, months=months),
            financials=self.analyze_financials(stock_symbol, quarters=quarters),
            dupont=self.analyze_dupont(stock_symbol, quarters=quarters, years=years),
            cash_flow=self.analyze_cash_flow(stock_symbol, quarters=quarters),
            dividends=self.analyze_dividends(stock_symbol, years=years),
        )

    def screen(
        self,
        symbols: list[str] | None = None,
        *,
        max_pe: float | None = None,
        max_pb: float | None = None,
        min_dividend_yield: float | None = None,
        min_revenue_yoy: float | None = None,
        min_gross_margin: float | None = None,
        min_operating_margin: float | None = None,
        min_roe: float | None = None,
        max_debt_ratio: float | None = None,
        min_cash_dividend: float | None = None,
        positive_fcf: bool = False,
        sort_by: str = "stock_symbol",
        descending: bool = True,
        limit: int | None = None,
    ) -> list[ScreenResult]:
        if sort_by not in SCREEN_SORT_FIELDS:
            raise ValueError(
                f"Unsupported sort_by {sort_by!r}; expected one of {', '.join(SCREEN_SORT_FIELDS)}"
            )

        target_symbols = symbols if symbols is not None else self.database.get_stored_symbols()
        results: list[ScreenResult] = []

        for sym in target_symbols:
            report = self.build_report(sym, months=12, quarters=8, years=5)
            item = ScreenResult(
                stock_symbol=report.stock_symbol,
                stock_name=report.stock_name,
                market_category=report.market_category,
                industry_category=report.industry_category,
                close_price=report.market.close_price,
                pe_ratio=report.market.pe_ratio,
                pb_ratio=report.market.pb_ratio,
                dividend_yield_pct=report.market.dividend_yield_pct,
                revenue_yoy_pct=report.revenue.yoy_pct,
                revenue_mom_pct=report.revenue.mom_pct,
                revenue_ytd_yoy_pct=report.revenue.ytd_yoy_pct,
                gross_margin_pct=report.financials.gross_margin_pct,
                operating_margin_pct=report.financials.operating_margin_pct,
                net_margin_pct=report.financials.net_margin_pct,
                roe_pct=report.financials.roe_pct,
                roa_pct=report.financials.roa_pct,
                debt_ratio_pct=report.financials.debt_ratio_pct,
                ttm_eps=report.financials.ttm_eps,
                free_cash_flow=report.cash_flow.free_cash_flow,
                latest_cash_dividend=report.dividends.latest_cash_dividend,
                latest_total_dividend=report.dividends.latest_total_dividend,
                dividend_streak_years=report.dividends.consecutive_cash_years,
            )

            if max_pe is not None and (item.pe_ratio is None or item.pe_ratio <= 0 or item.pe_ratio > max_pe):
                continue
            if max_pb is not None and (item.pb_ratio is None or item.pb_ratio <= 0 or item.pb_ratio > max_pb):
                continue
            if min_dividend_yield is not None and (
                item.dividend_yield_pct is None or item.dividend_yield_pct < min_dividend_yield
            ):
                continue
            if min_revenue_yoy is not None and (item.revenue_yoy_pct is None or item.revenue_yoy_pct < min_revenue_yoy):
                continue
            if min_gross_margin is not None and (item.gross_margin_pct is None or item.gross_margin_pct < min_gross_margin):
                continue
            if min_operating_margin is not None and (
                item.operating_margin_pct is None or item.operating_margin_pct < min_operating_margin
            ):
                continue
            if min_roe is not None and (item.roe_pct is None or item.roe_pct < min_roe):
                continue
            if max_debt_ratio is not None and (item.debt_ratio_pct is None or item.debt_ratio_pct > max_debt_ratio):
                continue
            if min_cash_dividend is not None and (
                item.latest_cash_dividend is None or item.latest_cash_dividend < min_cash_dividend
            ):
                continue
            if positive_fcf and (item.free_cash_flow is None or item.free_cash_flow <= 0):
                continue

            results.append(item)

        if sort_by == "stock_symbol":
            results.sort(key=lambda r: r.stock_symbol, reverse=False if not descending else True)
        else:
            # Always place None values at the bottom regardless of sort direction
            non_null = [r for r in results if getattr(r, sort_by) is not None]
            nulls = [r for r in results if getattr(r, sort_by) is None]
            non_null.sort(key=lambda r: getattr(r, sort_by), reverse=descending)
            results = non_null + nulls

        if limit is not None:
            results = results[:limit]
        return results


def _fmt_num(val: float | None, suffix: str = "", *, scale_bn: bool = False) -> str:
    if val is None:
        return "-"
    if scale_bn:
        return f"{val / 1e8:,.2f}億"
    return f"{val:,.2f}{suffix}"


def format_stock_report(report: StockReport) -> str:
    """Render a StockReport into a clean human-readable terminal summary."""
    header = report.stock_symbol
    if report.stock_name:
        header += f" {report.stock_name}"
    meta = [p for p in (report.market_category, report.industry_category) if p]
    if meta:
        header += f" ({' / '.join(meta)})"

    lines = [header, "=" * max(len(header), 40)]

    mkt = report.market
    lines.append(
        f"Market & Value  ({mkt.latest_trade_date or '-'}): "
        f"Close {_fmt_num(mkt.close_price)} | "
        f"P/E {_fmt_num(mkt.pe_ratio)} | P/B {_fmt_num(mkt.pb_ratio)} | "
        f"Yield {_fmt_num(mkt.dividend_yield_pct, '%')} | "
        f"52w {_fmt_num(mkt.low_52w)}-{_fmt_num(mkt.high_52w)}"
    )

    rev = report.revenue
    lines.append(
        f"Monthly Revenue ({rev.latest_date or '-'}): "
        f"{_fmt_num(rev.latest_revenue, scale_bn=True)} | "
        f"MoM {_fmt_num(rev.mom_pct, '%')} | YoY {_fmt_num(rev.yoy_pct, '%')} | "
        f"YTD YoY {_fmt_num(rev.ytd_yoy_pct, '%')}"
    )

    fin = report.financials
    lines.append(
        f"Profitability   ({fin.latest_quarter or '-'}): "
        f"GM {_fmt_num(fin.gross_margin_pct, '%')} | "
        f"OPM {_fmt_num(fin.operating_margin_pct, '%')} | "
        f"NM {_fmt_num(fin.net_margin_pct, '%')} | "
        f"TTM EPS {_fmt_num(fin.ttm_eps)}"
    )
    lines.append(
        f"Balance & ROE   ({fin.latest_quarter or '-'}): "
        f"ROE {_fmt_num(fin.roe_pct, '%')} | ROA {_fmt_num(fin.roa_pct, '%')} | "
        f"Debt Ratio {_fmt_num(fin.debt_ratio_pct, '%')} | "
        f"Current Ratio {_fmt_num(fin.current_ratio)}"
    )

    cf = report.cash_flow
    lines.append(
        f"Cash Flow (YTD) ({cf.latest_quarter or '-'}): "
        f"OCF {_fmt_num(cf.operating_cash_flow, scale_bn=True)} | "
        f"FCF {_fmt_num(cf.free_cash_flow, scale_bn=True)} | "
        f"OCF/NI {_fmt_num(cf.ocf_to_net_income)}"
    )

    div = report.dividends
    lines.append(
        f"Dividends       ({div.latest_year or '-'}): "
        f"Cash {_fmt_num(div.latest_cash_dividend)} | "
        f"Stock {_fmt_num(div.latest_stock_dividend)} | "
        f"Total {_fmt_num(div.latest_total_dividend)} | "
        f"Cash Streak {div.consecutive_cash_years}y"
    )
    return "\n".join(lines)


def format_screen_results(results: list[ScreenResult]) -> str:
    """Render ScreenResult rows into a compact aligned terminal table."""
    if not results:
        return "No stocks matched the screening criteria."

    headers = (
        f"{'Symbol':<8} {'Name':<10} {'Close':>8} {'P/E':>7} {'P/B':>6} {'Yield%':>7} "
        f"{'RevYoY%':>8} {'GM%':>7} {'ROE%':>7} {'Debt%':>7} {'CashDiv':>8}"
    )
    lines = [headers, "-" * len(headers)]
    for r in results:
        name = (r.stock_name or "-")[:10]
        lines.append(
            f"{r.stock_symbol:<8} {name:<10} "
            f"{_fmt_num(r.close_price):>8} {_fmt_num(r.pe_ratio):>7} "
            f"{_fmt_num(r.pb_ratio):>6} {_fmt_num(r.dividend_yield_pct):>7} "
            f"{_fmt_num(r.revenue_yoy_pct):>8} {_fmt_num(r.gross_margin_pct):>7} "
            f"{_fmt_num(r.roe_pct):>7} {_fmt_num(r.debt_ratio_pct):>7} "
            f"{_fmt_num(r.latest_cash_dividend):>8}"
        )
    return "\n".join(lines)
