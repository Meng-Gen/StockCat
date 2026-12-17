--------------------------------------------------------------------------------
-- Table: stock_symbol
--------------------------------------------------------------------------------

DROP TABLE IF EXISTS stock_symbol;

CREATE TABLE stock_symbol
(
  creation_dt timestamp without time zone DEFAULT now(),
  release_date date NOT NULL,
  stock_symbol text NOT NULL,
  stock_name text,
  isin_code text,
  listing_date date,
  market_category text,
  industry_category text,
  cfi_code text,
  CONSTRAINT stock_symbol_unique_key UNIQUE (release_date, stock_symbol)
)
WITH (
  OIDS=FALSE
);
ALTER TABLE stock_symbol
  OWNER TO stockcat;

--------------------------------------------------------------------------------
-- Table: balance_sheet
--------------------------------------------------------------------------------

DROP TABLE IF EXISTS balance_sheet;

CREATE TABLE balance_sheet
(
  creation_dt timestamp without time zone DEFAULT now(),
  release_date date NOT NULL,
  stock_symbol text NOT NULL,
  stmt_date date NOT NULL,
  account text NOT NULL,
  account_order smallint NOT NULL,
  value double precision,
  CONSTRAINT balance_sheet_unique_key UNIQUE (release_date, stock_symbol, stmt_date, account, account_order)
)
WITH (
  OIDS=FALSE
);
ALTER TABLE balance_sheet
  OWNER TO stockcat;

--------------------------------------------------------------------------------
-- Table: income_statement
--------------------------------------------------------------------------------

DROP TABLE IF EXISTS income_statement;

CREATE TABLE income_statement
(
  creation_dt timestamp without time zone DEFAULT now(),
  release_date date NOT NULL,
  stock_symbol text NOT NULL,
  stmt_date date NOT NULL,
  account text NOT NULL,
  account_order smallint NOT NULL,
  value double precision,
  CONSTRAINT income_statement_unique_key UNIQUE (release_date, stock_symbol, stmt_date, account, account_order)
)
WITH (
  OIDS=FALSE
);
ALTER TABLE income_statement
  OWNER TO stockcat;  
  
--------------------------------------------------------------------------------
-- Table: cash_flow
--------------------------------------------------------------------------------

DROP TABLE IF EXISTS cash_flow;

CREATE TABLE cash_flow
(
  creation_dt timestamp without time zone DEFAULT now(),
  release_date date NOT NULL,
  stock_symbol text NOT NULL,
  stmt_date date NOT NULL,
  account text NOT NULL,
  account_order smallint NOT NULL,
  value double precision,
  CONSTRAINT cash_flow_unique_key UNIQUE (release_date, stock_symbol, stmt_date, account, account_order)
)
WITH (
  OIDS=FALSE
);
ALTER TABLE cash_flow
  OWNER TO stockcat; 

--------------------------------------------------------------------------------
-- Table: operating_revenue
--------------------------------------------------------------------------------

DROP TABLE IF EXISTS operating_revenue;

CREATE TABLE operating_revenue
(
  creation_dt timestamp without time zone DEFAULT now(),
  release_date date NOT NULL,
  stock_symbol text NOT NULL,
  stmt_date date NOT NULL,
  account text NOT NULL,
  account_order smallint NOT NULL,
  value double precision,
  CONSTRAINT operating_revenue_unique_key UNIQUE (release_date, stock_symbol, stmt_date, account, account_order)
)
WITH (
  OIDS=FALSE
);
ALTER TABLE operating_revenue
  OWNER TO stockcat;

--------------------------------------------------------------------------------
-- Table: capital_increase_history
--------------------------------------------------------------------------------

DROP TABLE IF EXISTS capital_increase_history;

CREATE TABLE capital_increase_history
(
  creation_dt timestamp without time zone DEFAULT now(),
  release_date date NOT NULL,
  stock_symbol text NOT NULL,
  stmt_date date NOT NULL,
  account text NOT NULL,
  account_order smallint NOT NULL,
  value double precision,
  CONSTRAINT capital_increase_history_unique_key UNIQUE (release_date, stock_symbol, stmt_date, account, account_order)
)
WITH (
  OIDS=FALSE
);
ALTER TABLE capital_increase_history
  OWNER TO stockcat;

--------------------------------------------------------------------------------
-- Table: dividend_policy
--------------------------------------------------------------------------------

DROP TABLE IF EXISTS dividend_policy;

CREATE TABLE dividend_policy
(
  creation_dt timestamp without time zone DEFAULT now(),
  release_date date NOT NULL,
  stock_symbol text NOT NULL,
  stmt_date date NOT NULL,
  account text NOT NULL,
  account_order smallint NOT NULL,
  value double precision,
  CONSTRAINT dividend_policy_unique_key UNIQUE (release_date, stock_symbol, stmt_date, account, account_order)
)
WITH (
  OIDS=FALSE
);
ALTER TABLE dividend_policy
  OWNER TO stockcat;

--------------------------------------------------------------------------------
-- Table: daily_price
--------------------------------------------------------------------------------

DROP TABLE IF EXISTS daily_price;

CREATE TABLE daily_price
(
  creation_dt timestamp without time zone DEFAULT now(),
  trade_date date NOT NULL,
  stock_symbol text NOT NULL,
  open_price double precision,
  high_price double precision,
  low_price double precision,
  close_price double precision,
  volume bigint,
  turnover double precision,
  spread double precision,
  CONSTRAINT daily_price_unique_key UNIQUE (trade_date, stock_symbol)
)
WITH (
  OIDS=FALSE
);
ALTER TABLE daily_price
  OWNER TO stockcat;

--------------------------------------------------------------------------------
-- Table: weekly_price
--------------------------------------------------------------------------------

DROP TABLE IF EXISTS weekly_price;

CREATE TABLE weekly_price
(
  creation_dt timestamp without time zone DEFAULT now(),
  week_date date NOT NULL,
  trade_date date NOT NULL,
  stock_symbol text NOT NULL,
  open_price double precision,
  high_price double precision,
  low_price double precision,
  close_price double precision,
  volume bigint,
  turnover double precision,
  spread double precision,
  CONSTRAINT weekly_price_unique_key UNIQUE (week_date, stock_symbol)
)
WITH (
  OIDS=FALSE
);
ALTER TABLE weekly_price
  OWNER TO stockcat;

--------------------------------------------------------------------------------
-- Table: valuation (weekly — latest reading per ISO week)
--------------------------------------------------------------------------------

DROP TABLE IF EXISTS valuation;

CREATE TABLE valuation
(
  creation_dt timestamp without time zone DEFAULT now(),
  week_date date NOT NULL,
  trade_date date NOT NULL,
  stock_symbol text NOT NULL,
  pe_ratio double precision,
  pb_ratio double precision,
  dividend_yield double precision,
  CONSTRAINT valuation_unique_key UNIQUE (week_date, stock_symbol)
)
WITH (
  OIDS=FALSE
);
ALTER TABLE valuation
  OWNER TO stockcat;

