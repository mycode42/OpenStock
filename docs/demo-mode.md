# Demo mode

OpenStock has two demo paths. Neither submits orders to Alpaca, but only the dedicated local simulator is safe for trying the full order flow.

## Local simulator

Run:

```sh
npm run demo
```

This starts the normal web interface against an isolated SQLite database at `data/demo/openstock.db`, leaving the configured account database untouched. The simulator accepts supported limit-order actions locally; it does not send broker requests. Delete `data/demo/` to reset the simulator.

Market quotes and stock-price charts use a cached Yahoo Finance historical snapshot through the optional `yfinance` Python package when the full symbol snapshot succeeds. Install the isolated dependency with:

```sh
python3 -m venv .venv-yfinance
.venv-yfinance/bin/python -m pip install -r requirements-demo-yfinance.txt
```

The demo fetches once at startup and refreshes at most every 12 hours. Any request error, rate-limit response, empty series, or incomplete snapshot disables Yahoo data for that process and immediately returns quotes/charts to simulation. It does not retry after a failure; restart the demo process to try Yahoo again. If the optional Python environment is missing, the demo remains simulated. Yahoo data is historical, not a real-time quote feed.

Orders, positions, account activity, fills and portfolio/equity-performance curves remain simulated. The demo includes watchlist alerts, journal activity and simulated Algo Trader views, including Smart SPCX/ANT examples. Research jobs that write files or depend on scheduled system services are disabled. No demo data represents a live account.

## Starting the app without Alpaca credentials

If either manual Alpaca credential is missing, `npm start` creates `.env` if needed, prints setup instructions, and exits before launching the app. Add the paper credentials and run it again. Use `npm run demo` when you want a disposable database and to exercise the local simulated order flow.

Once the app is running, check its current mode and missing setup through `GET /api/demo-status`.

## Hosted demo

The public demo uses the same Yahoo historical market-data trial and simulated account/order behavior described above. Visitors who reach it through Cloudflare, or from outside loopback, cannot persist alert, order, trade, or journal edits in the shared database. Set `OPENSTOCK_PUBLIC_DEMO=1` to make every demo write read-only, including from the local machine. Local `npm run demo` on loopback without a Cloudflare visitor header still accepts simulated order-flow edits. The hosted demo is not a private account and must not be used for credentials or real account data. Use the local simulator above for development and order-flow testing.

Google ads on the demo load only after the visitor accepts the consent banner. Declining leaves the demo usable and does not load AdSense.

---
