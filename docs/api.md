# HTTP API

OpenStock serves its JSON API from the same origin as the web UI. Inspect `server/routes/` for request and response schemas before building integrations.

## Read endpoints

| Route | Purpose |
|---|---|
| `GET /health` | Service health and application version. |
| `GET /ads.txt` | AdSense publisher file. Served only in demo mode. |
| `GET /api/demo-status` | Current demo/configuration status, missing Alpaca setup, and process-managed services. |
| `GET /api/dashboard` | Dashboard watchlist and alert-level data. |
| `GET /api/live-prices` | Current quotes for display; does not write stock or alert state. |
| `GET /api/stocks` | Active watchlist. |
| `GET /api/stocks/archived` | Archived watchlist. |
| `GET /api/stocks/:id` | One watchlist stock. |
| `GET /api/stocks/:id/history` | Chart history; supports the broker query used by the UI. |
| `GET /api/stocks/:id/alert-levels` | Alert levels for one stock. |
| `GET /api/alpaca/journal` | Alpaca account, positions, fills, and journal analytics. |
| `GET /api/alpaca/orders` | Local order history. |
| `GET /api/alpaca/orders/config` | Public trading-mode settings. |
| `GET /api/trades` | Journal trades. |
| `GET /api/capital-events` | Journal capital movements. |
| `GET /api/algo-trader` | Algo Trader account payload. Query `account` selects equity, options, smart, or momentum. |
| `GET /api/algo-trader/universe` | Selected equity universe. |
| `GET /api/algo-trader/universe/:symbol/history` | Universe symbol chart history. |
| `GET /api/algo-trader/performance-history` | Account chart history. |
| `GET /api/algo-trader/momentum-paper` | Momentum paper account payload. |
| `GET /api/algo-trader/smart-research/candidates` | Saved Smart pair-research candidates. |
| `GET /api/algo-trader/research/archive` | Equity and options research archive. |
| `GET /api/algo-trader/research/lab` | Research lab overview, profiles, live parameters, and rules. |
| `GET /api/algo-trader/research/data-status` | Scheduled data-job status and recent logs. |
| `GET /api/algo-trader/research/jobs/:id` | Lab job status and stage progress. |
| `GET /api/algo-trader/research/jobs/:id/log` | Lab job log chunk. |
| `GET /api/algo-trader/research/jobs/:id/results` | Lab job results. |
| `GET /api/algo-trader/research/plan` | Saved profile plan for equity or options. |
| `GET /api/algo-trader/research/plan/preview` | Diff of the saved plan against live values. |
| `GET /api/algo-trader/research/control` | Nightly research timer and running-job state. |
| `GET /api/system/load` | Host CPU, memory, load, and process summary. |

## Mutations

Every `POST`, `PUT`, `PATCH`, and `DELETE` under `/api` must include an `Origin` header matching the server's own origin (scheme, host, and port). A missing or foreign Origin is rejected with 403. `GET` requests do not require Origin.

| Route | Purpose |
|---|---|
| `POST /api/refresh-prices` | Refresh dashboard quotes. |
| `POST /api/stocks` | Add a watchlist stock. |
| `PUT /api/stocks/:id` | Update a watchlist stock. |
| `POST /api/stocks/:id/restore` | Restore an archived stock. |
| `DELETE /api/stocks/:id` | Archive or delete a watchlist stock. |
| `POST /api/stocks/:id/alert-levels` | Add a price alert. |
| `POST /api/stocks/:id/percent-alerts` | Add a percentage alert. |
| `PUT /api/alert-levels/:id` | Update an alert level. |
| `POST /api/alert-levels/:id/rearm` | Rearm a retired alert. |
| `DELETE /api/alert-levels/:id` | Delete an alert level. |
| `POST /api/alpaca/watchlist/:id/alert-levels` | Add an Alpaca watchlist price alert. |
| `POST /api/alpaca/watchlist/:id/percent-alerts` | Add an Alpaca watchlist percentage alert. |
| `PUT /api/alpaca/alert-levels/:id` | Update an Alpaca alert level. |
| `PUT /api/alpaca/alert-levels/:id/order` | Turn the level's order switch on or off. Live enable needs the order token. |
| `POST /api/alpaca/alert-levels/:id/rearm` | Rearm an Alpaca alert. |
| `DELETE /api/alpaca/alert-levels/:id` | Delete an Alpaca alert. |
| `POST /api/alpaca/watchlist/:id/retire` | Retire an Alpaca watchlist symbol. |
| `POST /api/alpaca/watchlist/:id/restore` | Restore an Alpaca watchlist symbol. |
| `DELETE /api/alpaca/watchlist/:id` | Delete an Alpaca watchlist symbol. |
| `POST /api/alpaca/alert-levels/:id/orders` | Place a confirmed limit order from an alert level. |
| `POST /api/alpaca/orders/:id/cancel` | Cancel an open order. Live cancel needs the order token. |
| `POST /api/trades` | Add a journal trade. |
| `PUT /api/trades/:id` | Update a journal trade. |
| `POST /api/trades/:id/close` | Close a journal trade. |
| `POST /api/capital-events` | Add a journal deposit or withdrawal. |
| `POST /api/algo-trader/smart-research/check-pair` | Evaluate a Smart entry/exit pair. |
| `POST /api/algo-trader/smart-research/apply-proposal` | Apply a Smart settings proposal. Needs the order token. Disabled in demo mode. |
| `POST /api/algo-trader/smart-research/candidates` | Save a Smart research candidate. |
| `DELETE /api/algo-trader/smart-research/candidates/:id` | Delete a Smart research candidate. |
| `POST /api/algo-trader/research/jobs` | Start a research lab job. |
| `POST /api/algo-trader/research/jobs/:id/cancel` | Cancel a running lab job. |
| `PUT /api/algo-trader/research/plan` | Save the chosen profile plan. |
| `POST /api/algo-trader/research/plan/apply` | Apply the saved plan to the untracked runtime settings under the Algo Trader `data/` folder. |
| `POST /api/algo-trader/research/plan/rollback` | Roll back the last applied plan. |
| `POST /api/algo-trader/research/profiles` | Save a named lab profile. |
| `POST /api/algo-trader/research/promote` | Promote an options profile into the runtime options settings. |
| `POST /api/algo-trader/research/rollback` | Roll back the last options promotion. |
| `POST /api/algo-trader/research/theta-key` | Store a ThetaData key for research. |
| `POST /api/algo-trader/research/control/kill` | Stop running nightly and lab research. Works without a systemd user session by terminating matching research processes. |

Demo mode blocks watchlist edits, research writes, and Smart live-setting changes. The public demo also rejects persistent visitor edits; see [Demo mode](demo-mode.md). Local `npm run demo` still accepts simulated order-flow writes on loopback.

Live manual order actions require the live endpoint, `ALPACA_ALLOW_LIVE=1`, and the `X-OpenStock-Order-Token` header containing the configured `OPENSTOCK_ORDER_TOKEN`. Paper order actions do not use that token. Orders require explicit confirmation, are limit-only, and remain subject to notional caps. See [Configuration](configuration.md) and the [frozen trading policy](policy-frozen.md).

## Same-origin example

For a local installation, use its actual origin:

```sh
curl -X POST http://127.0.0.1:3000/api/stocks \
  -H 'Origin: http://127.0.0.1:3000' \
  -H 'Content-Type: application/json' \
  -d '{"symbol":"AAPL","name":"Apple"}'
```

Behind a trusted reverse proxy, set `OPENSTOCK_TRUST_PROXY=1` only when the proxy overwrites client-provided `X-Forwarded-Host` and `X-Forwarded-Proto`. The Origin must match the externally visible origin. Cloudflare visitor headers such as `CF-Connecting-IP` are trusted for rate limiting only when `OPENSTOCK_TRUST_PROXY=1` and the TCP connection comes from loopback. Without that flag, a forged `CF-Connecting-IP` is ignored and the request is counted by socket address. Do not expose this API publicly without authentication and access controls; the application itself has no user login.
