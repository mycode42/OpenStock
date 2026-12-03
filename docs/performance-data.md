# Performance data model

OpenStock distinguishes account value, strategy-sleeve value and external capital movements so that deposits are not mistaken for investment returns.

- Journal trades record entries, exits and fees. Open trades have no close date; realized-trade analytics use completed records.
- Capital events (initial capital, deposits, withdrawals and financing) are tracked separately from trading P/L.
- The manual Alpaca account's equity snapshots support its account curve; Alpaca daily history supplies older points when available.
- The Algo Trader Equity snapshots describe the whole shared Equity/Options Alpaca account. The Options family also keeps a separate sleeve ledger and performance series; it is not a second Alpaca account.
- Smart and Momentum histories belong to their own paper accounts. The Dashboard/manual account is separate and defaults to live; set its endpoint to paper and provide paper credentials if it should share Equity.
- Snapshot and fill ingestion is idempotent where broker identifiers are available. Analytics GET requests do not write trading state.
- Annualized-return and estimated-yearly-profit figures require at least 30 calendar days since initial capital. Volatility and Sharpe require at least 30 equity observations; otherwise the UI reports insufficient data.

See [Features](features.md) for the account views and [Configuration](configuration.md) for account separation.

---
