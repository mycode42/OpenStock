# OpenStock

  <img width="1000" alt="Concept artwork showing the OpenStock mobile dashboard" src="https://github.com/user-attachments/assets/64cedc0f-13f4-4e25-9e7e-cbe5a6c7e476" />

**A self-hosted Alpaca dashboard, trading journal, and paper-first algorithmic trading workspace.** See the [changelog](CHANGELOG.md) for release history.

> For research and personal use only; not investment advice. OpenStock can place orders on the Alpaca account you configure. Live trading is possible only after explicit configuration and can lose money.

**[Public demo](https://demo.openstock-trading.com/) uses simulated data.**

See [Demo mode](docs/demo-mode.md) for the difference between the hosted demo and a local simulator.

## Quick start: Demo run

Requirements: Node.js 22 or newer and a C/C++ build toolchain for the native SQLite dependency. Python 3.12 and Poetry 2.x are needed only when running the included Algo Trader strategy and research workers.

`npm run demo` starts a local simulator with its own database and simulated order flow. It does not contact a broker or use the normal database.

```sh
git clone https://github.com/mycode42/OpenStock.git
cd OpenStock
npm ci
npm run demo
```

Open <http://127.0.0.1:3000>. Delete `data/demo/` to reset the local demo. Changing its port: `PORT=3001 npm run demo`.

## Set up Production

The app uses Alpaca for quotes, charts, account data and manual orders. Copy the example environment file, then review it before entering credentials:

```sh
cp .env.example .env
micro .env

alternatively 
nano .env

```
**enter crednetials in .env file**

```sh
npm start
```

The example defaults the manual/Dashboard account to Alpaca paper trading. Add the Equity paper key and secret to `ALPACA_EQUITY_API_KEY` and `ALPACA_EQUITY_API_SECRET`, then copy the same key and secret into `ALPACA_MANUAL_API_KEY` and `ALPACA_MANUAL_API_SECRET` so Dashboard and Equity share one paper account. Start the production application with `npm start`. With no credentials, it opens in setup-required mode—not simulated mode—and does not contact a broker. `npm run demo` is the separate local simulator. To use a separate Dashboard account, set distinct manual credentials and its endpoint explicitly. For a separate live account, intentionally choose the live endpoint and follow the live-order safeguards below.


The manual account is selected by its API credentials; no account ID is needed. The web server listens on `127.0.0.1:3000` by default. Its API has no application login, so do not expose it directly to the public internet. For a private remote connection, use a restricted tailnet or a properly secured reverse proxy; see [deployment](DEPLOY.md).

### Private access from anywhere with Tailscale

For remote access to a personal installation, install [Tailscale](https://tailscale.com/download) on the server and the devices you use, and sign them into your tailnet. Start OpenStock as above, then run this on the server:

```bash
tailscale serve --bg 3000
tailscale serve status
```

Open the HTTPS URL printed by Serve from a device in your tailnet. Serve proxies to OpenStock's loopback-only listener and keeps the URL available only to your tailnet. If Tailscale asks you to enable HTTPS for the tailnet, follow its setup prompt. To stop serving OpenStock, run `tailscale serve off`. See the [Tailscale Serve guide](https://tailscale.com/docs/features/tailscale-serve).

This is a private access model: Tailscale decides which signed-in users and devices can reach OpenStock, while the app itself has no separate user login. Anyone allowed to reach this server through your tailnet can view its dashboard and use its API, so keep tailnet membership and access rules limited to people and devices you trust. OpenStock stays bound to `127.0.0.1`; do not expose it with Tailscale Funnel or a public reverse proxy unless you first add and review an application-level authentication layer. HTTPS encrypts traffic but does not restrict who can use a public URL.

Live orders require all of the following:

- `ALPACA_MANUAL_BASE_URL` set to the live endpoint;
- `ALPACA_ALLOW_LIVE=1`;
- a private `OPENSTOCK_ORDER_TOKEN` used to authorize live order actions.

Orders are limit-only. The per-order notional cap is $100,000; live orders also have a $300,000 UTC-day cap. Keep secrets in the ignored `.env` file and never commit them. Full settings and safety behavior are in [Configuration](docs/configuration.md).

Telegram alerts are optional. Configure `TELEGRAM_BOT_TOKEN` and `TELEGRAM_CHAT_ID`; the app runs its monitor cycle every 30 seconds, and `npm run monitor` can run one cycle manually.

## Algo Trader is the core of OpenStock

**Momentum Account**
  <img width="1000" alt="Algo-trader-momentum" src="https://github.com/user-attachments/assets/18e238b3-6aeb-4956-99d0-e3251dacd42d" />

**Smart Account**
  <img width="1000" alt="Algo-trader-smart" src="https://github.com/user-attachments/assets/ff2aa733-315f-4210-885a-95465ccd84fa" />

The Algo Trader is built into the main OpenStock application and is its primary strategy and research workspace—not a bolt-on product. Its account views, strategy activity, universe, and research tools are available from the app's main navigation.

- **Equity and Options:** one Alpaca paper account with an equity coordinator and its options strategy sleeve.
- **Smart:** a separate paper account using the H20 pullback rules for SPCX and ANT, with 1D, 1W, 1M, 3M, and ALL stock-chart views and SGOV reserve handling.
- **Momentum:** a separate paper account for the quarterly basket.

These are the three Algo Trader paper accounts. For a new setup, use the Equity paper credentials for the Dashboard/manual account too; copy the Equity key and secret into the manual fields in `.env` so it shares that account instead of requiring a fourth. If you want the Dashboard isolated from the strategies, configure its own manual credentials; that can be a separate live account with the live-order safeguards enabled.

## Page details: Features

These bundled screenshots show the built-in pages with simulated demo data.



<details>
<summary>More built-in pages: dashboard, Configure, Journal, and Settings</summary>

<img width="1000" alt="OpenStock dashboard watchlist in demo mode" src="docs/screenshots/dashboard.png" />

<img width="1000" alt="OpenStock dashboard with an interactive simulated price chart" src="docs/screenshots/dashboard-chart.png" />

<img width="1000" alt="OpenStock Configure page with watchlist alert levels" src="docs/screenshots/configure.png" />

<img width="1000" alt="OpenStock trading journal overview and equity curve in demo mode" src="docs/screenshots/journal.png" />

<img width="1000" alt="OpenStock journal performance and trade details" src="docs/screenshots/journal-details.png" />

<img width="1000" alt="OpenStock appearance and theme settings" src="docs/screenshots/settings.png" />

</details>

Detailed page descriptions: [Features](docs/features.md). For a fresh paper-first install, follow the [Getting started tutorial](docs/getting-started.md).

## Other pages

- **Dashboard and Configure:** USD watchlist, Alpaca quotes and history, alert levels, one-shot alerts, and manual limit orders.
- **Trading Journal:** Alpaca balances, positions and fills alongside journal trades, capital events and performance analytics.
- **Research and Settings:** research archives, strategy profiles, interactive equity/options research tools, appearance, and application preferences.

## Algo Trader setup

The Algo Trader UI is part of the main OpenStock web application. Its included Python strategy runners, research workers, and scheduled jobs run as separate services. To run those workers, use Python 3.12 and Poetry 2.x; the dashboard, account views, and research interface remain integrated in OpenStock.

Configure the account-specific `ALPACA_EQUITY_*`, `ALPACA_SMART_*` and `ALPACA_MOMENTUM_*` credentials in the root `.env`. Keep Algo endpoints on paper. Then follow [Algo Trader setup](algo-trader/docs/setup.md), [scheduled automations](algo-trader/docs/automations.md) and [operations](algo-trader/docs/operations.md). Enable strategy services only after their required paper accounts and settings are in place.

## Documentation

- [Getting started tutorial](docs/getting-started.md) · [Features](docs/features.md) · [Configuration](docs/configuration.md) · [Demo mode](docs/demo-mode.md)
- [API](docs/api.md) · [Architecture](docs/architecture.md) · [Monitoring](docs/monitoring.md)
- [Deployment](DEPLOY.md) · [Performance data](docs/performance-data.md) · [Frozen trading policy](docs/policy-frozen.md)
- [Algo Trader docs](algo-trader/docs/setup.md) · [Project history](docs/project-history.md)

## Development checks

```sh
npm test
npm run check
npm run audit:prod
cd algo-trader && poetry run pytest
```

## License

OpenStock is MIT-licensed; see [LICENSE](LICENSE). The Algo Trader subtree includes its own upstream attribution and license notices; see its [setup documentation](algo-trader/docs/setup.md).
