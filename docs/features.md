# Features

OpenStock is a self-hosted Alpaca dashboard and trading workspace. See [Demo mode](demo-mode.md) before trying order flows.

## Dashboard and Configure

The Dashboard shows the USD watchlist, current Alpaca prices, alert levels and stock history. Configure manages the watchlist and alert levels, including percentage alerts and manual limit orders. Alert levels are one-shot per episode; a retired level must be rearmed before it can fire again.

The live-price refresh is for display. It does not update watchlist state, alert state, history or account snapshots.

## Trading Journal

The Journal combines Alpaca account balances, positions and fills with journal trades and capital events. Analytics include returns, P/L, drawdown and trade statistics. Deposits and withdrawals are tracked separately from trading P/L. Metrics that do not have enough observations are shown as unavailable rather than estimated.

## Algo Universe and Algo Trader

Algo Universe shows the selected universe and its available quote/history data. The Algo Trader page has three account views:

- **Equity:** the equity coordinator and its options strategy family. Options trading uses the same Alpaca account; the options sleeve tracks its own ledger and activity within the shared account.
- **Smart:** a standalone paper account running the H20 pullback strategy on SPCX and ANT. It has individual stock charts with 1D, 1W, 1M, 3M and ALL ranges. ANT remains ineligible until it has enough completed sessions for the H20 reference. Idle cash may be held in SGOV under the Smart reserve rules.
- **Momentum:** a separate paper account with a quarterly, five-name momentum basket. Its account page is read-only; the scheduled paper job owns rebalancing.

These are separate account configurations, not three views of one broker account. Keep Smart and Momentum on their own paper accounts; see [Configuration](configuration.md) and [Algo Trader setup](../algo-trader/docs/setup.md).

## Research

The Research page provides interactive equity and options research, saved run archives, profiles and strategy settings. The status panel reports scheduled research-data work when its systemd status files are present. Research settings and jobs can write files or start compute jobs; demo mode disables these writes.

ThetaData history and LLM-based reports require their own provider configuration and scheduled jobs. They are optional and are not needed to run the dashboard, journal or paper-account views. See the [Algo Trader automation](../algo-trader/docs/automations.md) and [operations](../algo-trader/docs/operations.md) guides.

## Settings and appearance

Settings provides application preferences and theme controls. The chosen appearance is stored in the browser.

---
