PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

--------------------------------------------------------------------------------
-- Table: stock_symbol
--------------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS stock_symbol
(
  creation_dt TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  release_date TEXT NOT NULL,
  stock_symbol TEXT NOT NULL,
  stock_name TEXT,
  isin_code TEXT,
  listing_date TEXT,
  market_category TEXT,
  industry_category TEXT,
  cfi_code TEXT,
  CONSTRAINT stock_symbol_unique_key UNIQUE (release_date, stock_symbol)
);

CREATE INDEX IF NOT EXISTS idx_stock_symbol_release_cfi
  ON stock_symbol (release_date, cfi_code, stock_symbol);

--------------------------------------------------------------------------------
-- Table: balance_sheet
--------------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS balance_sheet
(
  creation_dt TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  release_date TEXT NOT NULL,
  stock_symbol TEXT NOT NULL,
  stmt_date TEXT NOT NULL,
  account TEXT NOT NULL,
  account_order INTEGER NOT NULL,
  value REAL,
  CONSTRAINT balance_sheet_unique_key UNIQUE (release_date, stock_symbol, stmt_date, account, account_order)
);

CREATE INDEX IF NOT EXISTS idx_balance_sheet_symbol_date
  ON balance_sheet (stock_symbol, stmt_date);

--------------------------------------------------------------------------------
-- Table: income_statement
--------------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS income_statement
(
  creation_dt TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  release_date TEXT NOT NULL,
  stock_symbol TEXT NOT NULL,
  stmt_date TEXT NOT NULL,
  account TEXT NOT NULL,
  account_order INTEGER NOT NULL,
  value REAL,
  CONSTRAINT income_statement_unique_key UNIQUE (release_date, stock_symbol, stmt_date, account, account_order)
);

CREATE INDEX IF NOT EXISTS idx_income_statement_symbol_date
  ON income_statement (stock_symbol, stmt_date);

--------------------------------------------------------------------------------
-- Table: cash_flow
--------------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS cash_flow
(
  creation_dt TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  release_date TEXT NOT NULL,
  stock_symbol TEXT NOT NULL,
  stmt_date TEXT NOT NULL,
  account TEXT NOT NULL,
  account_order INTEGER NOT NULL,
  value REAL,
  CONSTRAINT cash_flow_unique_key UNIQUE (release_date, stock_symbol, stmt_date, account, account_order)
);

CREATE INDEX IF NOT EXISTS idx_cash_flow_symbol_date
  ON cash_flow (stock_symbol, stmt_date);

--------------------------------------------------------------------------------
-- Table: operating_revenue
--------------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS operating_revenue
(
  creation_dt TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  release_date TEXT NOT NULL,
  stock_symbol TEXT NOT NULL,
  stmt_date TEXT NOT NULL,
  account TEXT NOT NULL,
  account_order INTEGER NOT NULL,
  value REAL,
  CONSTRAINT operating_revenue_unique_key UNIQUE (release_date, stock_symbol, stmt_date, account, account_order)
);

CREATE INDEX IF NOT EXISTS idx_operating_revenue_symbol_date
  ON operating_revenue (stock_symbol, stmt_date);

--------------------------------------------------------------------------------
-- Table: capital_increase_history
--------------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS capital_increase_history
(
  creation_dt TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  release_date TEXT NOT NULL,
  stock_symbol TEXT NOT NULL,
  stmt_date TEXT NOT NULL,
  account TEXT NOT NULL,
  account_order INTEGER NOT NULL,
  value REAL,
  CONSTRAINT capital_increase_history_unique_key UNIQUE (release_date, stock_symbol, stmt_date, account, account_order)
);

CREATE INDEX IF NOT EXISTS idx_capital_increase_history_symbol_date
  ON capital_increase_history (stock_symbol, stmt_date);

--------------------------------------------------------------------------------
-- Table: dividend_policy
--------------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS dividend_policy
(
  creation_dt TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  release_date TEXT NOT NULL,
  stock_symbol TEXT NOT NULL,
  stmt_date TEXT NOT NULL,
  account TEXT NOT NULL,
  account_order INTEGER NOT NULL,
  value REAL,
  CONSTRAINT dividend_policy_unique_key UNIQUE (release_date, stock_symbol, stmt_date, account, account_order)
);

CREATE INDEX IF NOT EXISTS idx_dividend_policy_symbol_date
  ON dividend_policy (stock_symbol, stmt_date);

--------------------------------------------------------------------------------
-- Table: daily_price
--------------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS daily_price
(
  creation_dt TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  trade_date TEXT NOT NULL,
  stock_symbol TEXT NOT NULL,
  open_price REAL,
  high_price REAL,
  low_price REAL,
  close_price REAL,
  volume REAL,
  turnover REAL,
  spread REAL,
  CONSTRAINT daily_price_unique_key UNIQUE (trade_date, stock_symbol)
);

CREATE INDEX IF NOT EXISTS idx_daily_price_symbol_date
  ON daily_price (stock_symbol, trade_date);

--------------------------------------------------------------------------------
-- Table: weekly_price
--------------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS weekly_price
(
  creation_dt TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  week_date TEXT NOT NULL,
  trade_date TEXT NOT NULL,
  stock_symbol TEXT NOT NULL,
  open_price REAL,
  high_price REAL,
  low_price REAL,
  close_price REAL,
  volume REAL,
  turnover REAL,
  spread REAL,
  CONSTRAINT weekly_price_unique_key UNIQUE (week_date, stock_symbol)
);

CREATE INDEX IF NOT EXISTS idx_weekly_price_symbol_date
  ON weekly_price (stock_symbol, week_date);

--------------------------------------------------------------------------------
-- Table: valuation (weekly — latest reading per ISO week)
--------------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS valuation
(
  creation_dt TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  week_date TEXT NOT NULL,
  trade_date TEXT NOT NULL,
  stock_symbol TEXT NOT NULL,
  pe_ratio REAL,
  pb_ratio REAL,
  dividend_yield REAL,
  CONSTRAINT valuation_unique_key UNIQUE (week_date, stock_symbol)
);

CREATE INDEX IF NOT EXISTS idx_valuation_symbol_date
  ON valuation (stock_symbol, week_date);
