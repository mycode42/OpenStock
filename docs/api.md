# HTTP API

OpenStock serves its JSON API from the same origin as the web UI. The routes below are the current application surface; inspect server/routes/ for request and response schemas before building integrations.

## Read endpoints

| Route | Purpose |
|---|---|
| GET /health | Service health and application version. |
| GET /api/demo-status | Current demo/configuration status and missing Alpaca setup. |
| GET /api/dashboard | Dashboard watchlist and alert-level data. |
| GET /api/live-prices | Current Alpaca quotes for display; does not write stock or alert state. |
| GET /api/stocks, /api/stocks/archived, /api/stocks/:id | Active, archived and individual watchlist data. |
| GET /api/stocks/:id/history | Chart history; supports the broker query used by the UI. |
| GET /api/alpaca/journal | Alpaca account, positions and fill information. |
| GET /api/alpaca/orders, /api/alpaca/orders/config | Local order history and public trading-mode settings. |
| GET /api/trades, /api/capital-events | Journal records and capital movements. |
| GET /api/algo-trader, /api/algo-trader/universe | Algo Trader account payload and selected universe. |
| GET /api/algo-trader/performance-history, /api/algo-trader/universe/:symbol/history | Account and symbol chart history. |
| GET /api/algo-trader/research/* | Research lab state, archives, plans, status, job progress, logs and results. |
| GET /api/system/load | Host CPU, memory, load and process summary. |

## Mutations

The API supports watchlist and alert-level edits, journal trade and capital-event changes, manual order submission/cancellation, and Algo research job/plan actions. Route details are grouped in these modules:

- server/routes/stocks.js and server/routes/alpaca.js
- server/routes/journal.js
- server/routes/algo-trader.js

Every POST, PUT, PATCH and DELETE under /api must include an Origin header matching the server's own origin (scheme, host and port). A missing or foreign Origin is rejected with 403. GET requests do not require Origin. Demo mode blocks configured classes of writes, including real broker orders and interactive research changes.

Live manual order actions require the live endpoint, ALPACA_ALLOW_LIVE=1 and the X-OpenStock-Order-Token header containing the configured OPENSTOCK_ORDER_TOKEN. Paper order actions do not use that token. Orders require explicit confirmation, are limit-only, and remain subject to notional caps. See [Configuration](configuration.md) and the [frozen trading policy](policy-frozen.md).

## Same-origin example

For a local installation, use its actual origin:

```sh
curl -X POST http://127.0.0.1:3000/api/stocks \
  -H 'Origin: http://127.0.0.1:3000' \
  -H 'Content-Type: application/json' \
  -d '{"symbol":"AAPL","name":"Apple"}'
```

Behind a trusted reverse proxy, set OPENSTOCK_TRUST_PROXY=1 only when the proxy overwrites client-provided X-Forwarded-Host and X-Forwarded-Proto. The Origin must match the externally visible origin. Do not expose this API publicly without authentication and access controls; the application itself has no user login.

---
