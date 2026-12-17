SQLite (Default)
----------------

Official Site: https://www.sqlite.org/

StockCat uses Python's built-in `sqlite3` module by default and stores data in a single local file:

```
./stockcat/data/stockcat.db
```

Tables are automatically initialized on first connection using the schema in `database/sqlite/init.sql` (WAL mode enabled).

Manual Initialization
---------------------
```bash
mkdir -p stockcat/data
sqlite3 stockcat/data/stockcat.db < database/sqlite/init.sql
```

Inspect Database (`sqlite3`)
----------------------------
* Open database: `sqlite3 stockcat/data/stockcat.db`
* List tables: `.tables`
* Show schema: `.schema stock_symbol`
* Pretty output: `.mode box` (or `.headers on` + `.mode column`)
* Example query:
  ```sql
  SELECT stock_symbol, stmt_date, account, value
  FROM operating_revenue
  WHERE stock_symbol = '2330'
  ORDER BY stmt_date DESC
  LIMIT 12;
  ```

Dump Schema or Backup
---------------------
* Dump schema only: `sqlite3 stockcat/data/stockcat.db .schema > database/sqlite/schema_dump.sql`
* Hot backup (safe with WAL): `sqlite3 stockcat/data/stockcat.db ".backup 'stockcat_backup.db'"`
