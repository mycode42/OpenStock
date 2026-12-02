# OpenStock

  <img width="1000" alt="gta-6-fan-art" src="https://github.com/user-attachments/assets/64cedc0f-13f4-4e25-9e7e-cbe5a6c7e476" />

**A self-hosted stock dashboard, trading journal, and algo trading unit built on Alpaca.**


> **Changelog:** [CHANGELOG.md](CHANGELOG.md) lists every release, the dashboard and the Algo Trader together. Latest: 3.5.3.

> **Public demo:** https://demo.openstock-trading.com/ runs the same interface on simulated data. No broker is contacted. Settings are read-only and research runs are disabled there.

## Support OpenStock

If OpenStock is useful to you, please consider [making a donation via PayPal](https://www.paypal.com/paypalme/andreasguerster/42). Your support helps fund ongoing development; every contribution is appreciated.

> **For research and personal use only.** OpenStock is not investment advice and comes with no warranty. Orders it places are real orders on the account you configure, and they can lose money.

  <img width="1000" alt="Dashboard-Miami" src="https://github.com/user-attachments/assets/cd54791c-dfc4-4f50-90b8-858e0407d4d8" />


## Documentation

- Dashboard: [features](docs/features.md), [configuration](docs/configuration.md), [monitoring](docs/monitoring.md), [API](docs/api.md), [architecture](docs/architecture.md), [deployment](DEPLOY.md).
- Algo Trader: [setup](algo-trader/docs/setup.md), [scheduled automations](algo-trader/docs/automations.md), [operations](algo-trader/docs/operations.md), [research and configuration](algo-trader/docs/research-and-config.md), [options trading](algo-trader/docs/options_trading.md), [options research](algo-trader/docs/options_research.md), [LLM-driven strategy](algo-trader/docs/llm_driven_strategy.md), [adaptive research](algo-trader/docs/adaptive_research.md).

## Quick start: try the demo

To look around without installing anything, open the [public demo](https://demo.openstock-trading.com/). To run it yourself, you need Node.js 22 or newer and a C/C++ toolchain with Python 3 (for the `better-sqlite3` module). No broker account is needed.

```bash
git clone https://github.com/mycode42/OpenStock.git
cd OpenStock
npm ci
npm run demo
```

Open http://127.0.0.1:3000. The demo runs the real interface on a simulated paper account. You get a six-stock watchlist with alert levels, held positions and a journal. Open **Configure** to try the real-order switch and budgets, and place a limit order from an alert. Orders are simulated and nothing is sent to a broker. The demo uses its own database under `data/demo/`. Delete that folder to start over. To use another port, add `PORT=3001` before `npm run demo`. See [Demo mode](docs/demo-mode.md).

## Set up for real

The same app starts in demo mode whenever `ALPACA_MANUAL_API_KEY` and `ALPACA_MANUAL_API_SECRET` are empty, so the steps below switch it to your Alpaca account.

```bash
cp .env.example .env
# Edit .env: set ALPACA_MANUAL_API_KEY and ALPACA_MANUAL_API_SECRET.
# Use paper keys unless you mean to trade live.
npm start
```

Open http://127.0.0.1:3000. The server binds to `127.0.0.1` only.

- `.env` is read from the repository directory and is ignored by Git. Never commit credentials.
- Alpaca provides quotes and chart history (SIP when your account has it, IEX otherwise). OpenStock needs no account ID.
- Telegram alerts are optional: set `TELEGRAM_BOT_TOKEN` and `TELEGRAM_CHAT_ID`, then run `npm run monitor` for one monitoring cycle. The dashboard runs the cycle every 30 seconds once Alpaca is configured.
- Live trading is off by default. It needs `ALPACA_ALLOW_LIVE=1` and `OPENSTOCK_ORDER_TOKEN`, and every order is capped at $100,000.
- To run it as a service on a Linux host, see [DEPLOY.md](DEPLOY.md).

### Private access from anywhere with Tailscale

For remote access to a personal installation, install [Tailscale](https://tailscale.com/download) on the server and the devices you use, and sign them into your tailnet. Start OpenStock as above, then run this on the server:

```bash
tailscale serve --bg 3000
tailscale serve status
```

Open the HTTPS URL printed by Serve from a device in your tailnet. Serve proxies to OpenStock's loopback-only listener and keeps the URL available only to your tailnet. If Tailscale asks you to enable HTTPS for the tailnet, follow its setup prompt. To stop serving OpenStock, run `tailscale serve off`. See the [Tailscale Serve guide](https://tailscale.com/docs/features/tailscale-serve).

This is a private access model: Tailscale decides which signed-in users and devices can reach OpenStock, while the app itself has no separate user login. Anyone allowed to reach this server through your tailnet can view its dashboard and use its API, so keep tailnet membership and access rules limited to people and devices you trust. OpenStock stays bound to `127.0.0.1`; do not expose it with Tailscale Funnel or a public reverse proxy unless you first add and review an application-level authentication layer. HTTPS encrypts traffic but does not restrict who can use a public URL.

Check the setup at any time with `curl -s http://127.0.0.1:3000/api/demo-status`. It reports whether the app is in demo mode and what is missing.

## Algo Trader

  <img width="1000" alt="algo-trader" src="https://github.com/user-attachments/assets/4b5fce03-4ebc-4de9-8315-145b27318721" />



The Equity Account runs the rule-based equity coordinator and its options sleeve on the same Alpaca account. Momentum and Smart are additional standalone paper accounts: Momentum runs a quarterly basket, while Smart runs an intraday H20 pullback strategy on SPCX and ANT. The Algo Trader also includes equity and options research labs with walk-forward validation and full-history simulations.

  <img width="1000" alt="Algo_Trader-Momentum" src="https://github.com/user-attachments/assets/fe570118-54af-4528-8e55-e0740a35902a" />


Requirements: Python 3.12 and Poetry 2.x (Python 3.11 and 3.13 are not supported), plus a C compiler toolchain for the optional Cython extensions.

1. Add `ALPACA_EQUITY_API_KEY`, `ALPACA_EQUITY_API_SECRET` and `ALPACA_EQUITY_ACCOUNT_ID` to the root `.env`. The options sleeve shares this account and credentials; if you set any `ALPACA_OPTIONS_*` overrides, they must use the same account.
2. To enable Momentum or Smart, create a separate Alpaca paper account for each and add its `ALPACA_MOMENTUM_*` or `ALPACA_SMART_*` credentials and account ID. Keep all Algo Trader account URLs on paper.
3. Leave `ALGO_TRADER_ROOT=./algo-trader` as it is.
4. Run the one-time setup from the subtree, with the Telegram chat that receives the reports:

   ```bash
   cd algo-trader
   scripts/setup.sh
   ```

   This installs the Python dependencies and renders the systemd user units into `~/.config/systemd/user`, with no root. It does not start them.
5. Start the Equity and Options daemons: `systemctl --user enable --now equity options`. They trade the same Equity account. Then enable the scheduled jobs in [Scheduled automations](algo-trader/docs/automations.md#setup), including `momentum-paper.timer` and `smart.timer` for those accounts.

Details: [Algo setup](algo-trader/docs/setup.md), [Scheduled automations](algo-trader/docs/automations.md) and [Operations](algo-trader/docs/operations.md).

## Docker or Podman

The image runs the web app. It does not include the Algo Trader source or any data; you mount them when you run it. The server binds to `127.0.0.1` inside the container, so the container uses host networking. That needs a Linux host. Docker Desktop on macOS or Windows does not support it, so run those machines with `npm start` instead.

Commands below use `docker`. Rootless Podman accepts the same arguments; replace `docker` with `podman`.

```bash
# Build the image from the repository root.
docker build -t openstock .

# Demo: no credentials, so the app starts in demo mode. The container has an empty watchlist and refuses orders;
# for the full simulated demo with orders, use npm run demo.
docker run --rm --network host -e PORT=3000 -e DATABASE_PATH=/data/openstock.db \
  -v openstock-data:/data openstock
```

Open http://127.0.0.1:3000. The database lives in the `openstock-data` volume.

For your real account, pass the same `.env` you use locally and mount the Algo tree read-only:

```bash
docker run -d --name openstock --network host --env-file .env \
  -e DATABASE_PATH=/data/openstock.db \
  -v openstock-data:/data \
  -v "$PWD/algo-trader:/app/algo-trader:ro" \
  openstock

docker logs -f openstock          # follow the server log
docker stop openstock             # stop it
```

Notes:

- The web container runs the Alpaca monitor every 30 seconds when Alpaca credentials are set, so no second container is needed. Its database is created on first start. To run one cycle by hand: `docker exec openstock node scripts/monitor.js`.
- Mounting `algo-trader` read-only is what lets the Algo pages read their data and strategy settings. Without it, those pages show an error. The mount is read-only, so the container cannot change the Algo files.
- Keep `ALGO_TRADER_ROOT` as `./algo-trader`, and keep `ALPACA_OPTIONS_ACCOUNT_ID` in `.env`, equal to the Equity account ID. The options history is keyed by that ID.
- To update, pull the repository, rebuild the image, and recreate the container with the same arguments. The data volume is kept.

## Checks

```bash
npm test          # the full Node test suite
npm run check     # syntax and PWA asset checks
npm run audit:prod
```

The Algo Trader has its own suite: `cd algo-trader && poetry run pytest`.

## Configuration

`.env` holds every setting. Start from `.env.example`, and set `OPENSTOCK_CONFIG_FILE` to load a different file.

| Variable | Default | Description |
|----------|---------|-------------|
| `ALPACA_MANUAL_API_KEY` / `_SECRET` | empty | Alpaca keys for the dashboard account. Empty means demo mode. |
| `ALPACA_MANUAL_BASE_URL` | `https://paper-api.alpaca.markets/v2` | Trading endpoint. Any other URL is live trading and needs `ALPACA_ALLOW_LIVE=1` and `OPENSTOCK_ORDER_TOKEN`. |
| `ALPACA_DATA_FEED` | `sip` | Stock-data feed. Falls back to `iex` when SIP access is denied. |
| `TELEGRAM_BOT_TOKEN` / `TELEGRAM_CHAT_ID` | empty | Alert delivery. |
| `DATABASE_PATH` | `database/openstock.db` | SQLite database. Relative paths resolve from the checkout. |
| `PORT` | `3000` | Web server port. The server always binds to `127.0.0.1`. |
| `ALGO_TRADER_ROOT` | `./algo-trader` | Algo Trader directory. |
| `ALPACA_EQUITY_*`, `ALPACA_OPTIONS_*` | empty | Keys and account IDs for the Algo sleeves. |

The full list, with defaults and notes, is in [Configuration](docs/configuration.md).

Prices, amounts and performance values are shown rounded to two decimals. Journal fields keep the precision you enter, up to six decimals. The Dashboard polls `/api/live-prices` while visible; that endpoint is display-only and never writes stock state, history, alert state or equity snapshots.

## Features

- **Dashboard:** Alpaca USD quotes, alert levels, and Alpaca price-history charts.

  <img width="1000" alt="Dashboard" src="https://github.com/user-attachments/assets/dcb4dfcb-f9b7-41dd-97f7-010919d0cc33" />

- **Monitoring:** a one-shot monitor cycle (run by `npm run monitor` or a scheduler) that checks BUY and SELL thresholds against Alpaca quotes. Alerts fire once per episode and use a durable outbox for Telegram delivery.

  <img width="1000" alt="Monitoring" src="https://github.com/user-attachments/assets/a767c27e-9ffb-4fcd-8e55-caeb908495fe" />

- **Manual trading:** triggers can be equipped with real trades that are executed when fired. <br>
  ***Custom budget configuration for buy triggers***  |  ***full position sold at sell triggers***

  <img width="1000" alt="Manual-trading" src="https://github.com/user-attachments/assets/d8257c0c-4b27-4e58-8dfb-8c1886c0de70" />

- **Trading journal:** reads Alpaca account balances, positions, and fills in USD.

  <img width="1000" alt="Trading-Journal" src="https://github.com/user-attachments/assets/f9e16db8-b9a2-4d44-a9c0-082c059dfeef" />

- **Universe:** shows the current selected dynamic algo trading universe.

  <img width="1000" alt="Universe" src="https://github.com/user-attachments/assets/1f382cd4-24d9-4d2f-aa49-f341acf6badf" />

- **Performance:** per strategy P&L and latest coordinator & trading activity 

  <img width="1000" alt="Algo-Performance" src="https://github.com/user-attachments/assets/39136276-48c6-452b-8795-de5a7604d480"/>

- **Research Lab:** Shows nightly research history and lets you start equity and options research runs.

  <img width="1000" alt="Research" src="https://github.com/user-attachments/assets/287d75c0-c1cb-4ffe-9840-0490c4167d8c"/>
  <img width="1000" alt="Research" src="https://github.com/user-attachments/assets/44c120a7-ad5c-4c82-9241-1a0d54b77a8e" />


- **Themes:** twelve colour themes, each in light, dark or system mode. The choice is saved in the browser.

  <img width="1000" alt="Themes" src="https://github.com/user-attachments/assets/0d195d8d-4d29-469c-87d4-0a062f31791a"/>



## License and credits

OpenStock is licensed under the MIT License ([LICENSE](LICENSE)). The Algo Trader in [algo-trader/](algo-trader/) retains its own MIT license and upstream notice for [virattt/ai-hedge-fund](https://github.com/virattt/ai-hedge-fund). See [Algo setup](algo-trader/docs/setup.md).
