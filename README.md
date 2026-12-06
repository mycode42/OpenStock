# OpenStock

  <img width="1000" alt="Concept artwork showing the OpenStock mobile dashboard" src="https://github.com/user-attachments/assets/64cedc0f-13f4-4e25-9e7e-cbe5a6c7e476" />

**A self-hosted Alpaca dashboard, trading journal, and paper-first algorithmic trading workspace.** The Dashboard's separate manual account defaults to Alpaca live, with live orders locked until explicitly enabled. See the [changelog](CHANGELOG.md) for release history.

> For research and personal use only; not investment advice. OpenStock can place orders on the Alpaca account you configure. Live trading is possible only after explicit configuration and can lose money.

**[Public demo](https://demo.openstock-trading.com/) uses Yahoo Finance historical data for market quotes/charts when available, with automatic fallback to simulation.** Account activity, positions, fills and portfolio-performance curves remain simulated.

See [Demo mode](docs/demo-mode.md) for the difference between the hosted demo and a local simulator.

## Quick start: Demo and Production run
**runs on Linux, MacOS and Windows**

For the web app, install Node.js 22 or newer and a C/C++ build toolchain for its native SQLite dependency. A complete production setup with the Algo Trader also needs Python 3.12–3.14 and Poetry 2.x. Automatic Algo Trader services are supported on Linux (systemd), macOS (launchd), and Windows through WSL 2.

### Demo

`npm run demo` starts an isolated local demo with its own database and simulated order flow. Market quotes/charts use a cached Yahoo Finance history snapshot when available; any Yahoo error disables that source and reverts market data to simulation. The demo never contacts a broker or uses the normal database.

```sh
git clone https://github.com/mycode42/OpenStock.git
cd OpenStock
npm ci
npm run demo
```

Open <http://127.0.0.1:3000>. Delete `data/demo/` to reset the local demo. Change its port with `PORT=3001 npm run demo`. To enable Yahoo history locally, install the isolated optional dependency with `python3 -m venv .venv-yfinance && .venv-yfinance/bin/python -m pip install -r requirements-demo-yfinance.txt`; if it is absent, charts stay simulated.

### Production: web app and Algo Trader

On Linux and macOS, install Node.js 22 or newer, Python 3.12–3.14, and a C/C++ build toolchain for the native SQLite and optional Python extensions. On macOS, install Command Line Tools if needed. `npm start` installs Poetry 2.x if needed, installs Algo Trader dependencies, and starts supported user-level services. No root access is used. On Windows, these Linux dependencies are installed or used inside WSL; a Windows Python installation is not needed.

On Linux and macOS, install dependencies and start OpenStock from the checkout:

```sh
git clone https://github.com/mycode42/OpenStock.git
cd OpenStock
npm ci
npm start
```

On Windows, install WSL 2 with an Ubuntu distribution once. Run `git pull` and `npm start` from PowerShell in the Windows checkout; `npm start` delegates the complete app to WSL, installs Node 22 and Linux npm dependencies there, and runs the web app and Algo services together. The first WSL start installs Python 3.12–3.14 and the C/C++ build tools from Ubuntu packages when no supported Python is available; it may ask for your WSL sudo password. PowerShell `npm ci` is not required because the WSL launcher installs the Linux dependencies. Keep that PowerShell window open while using the app so its Algo services and timers stay running.

For a fresh Windows checkout, run `npm start` from PowerShell. Do not run `npm ci` in PowerShell; the WSL launcher runs it with Linux Node and dependencies.

#### Step 1 — prepare your settings

Run `npm start` once. On a fresh checkout, OpenStock creates a private `.env`, prints the setup instructions, and exits. Add the separate manual/Dashboard account key and secret as `ALPACA_MANUAL_API_KEY` and `ALPACA_MANUAL_API_SECRET`; its endpoint defaults to live. Live order actions remain locked until you explicitly set `ALPACA_ALLOW_LIVE=1` and configure `OPENSTOCK_ORDER_TOKEN`. Algo services use separate paper accounts: Equity and Options share `ALPACA_EQUITY_*`; Smart and Momentum use their own.

#### Step 2 — start OpenStock

Save `.env`, then run `npm start` again. OpenStock starts the website, initializes the coordinator database, and ensures supported services and core timers are running. Algo daemons wait for their account credentials, so the dashboard can start while accounts are being configured. Optional LLM timers and ThetaData stay disabled until configured. Linux services need a running systemd user manager; macOS scheduled jobs run while you are logged in and the Mac is awake. For service details, see [Algo Trader setup](algo-trader/docs/setup.md).

For an isolated demo database and simulated account/order flow, explicitly run `npm run demo`; the optional Yahoo historical market data and fallback behavior are described in [Demo mode](docs/demo-mode.md).

## Production configuration and security

The app uses Alpaca for quotes, charts, account data and manual orders. `ALPACA_MANUAL_*` configures the separate Dashboard/manual account, while Equity, Smart and Momentum remain on their paper accounts. If you want the Dashboard to use Equity paper instead, set `ALPACA_MANUAL_BASE_URL=https://paper-api.alpaca.markets/v2` and copy the Equity paper key and secret to the manual fields. The app does not copy credentials automatically. Live account data can load with manual credentials, but live order actions still require both explicit safeguards.

The manual account is selected by its API credentials; no account ID is needed. The web server listens on `127.0.0.1:3000` by default. Its API has no application login, so do not expose it directly to the public internet. For private remote access, use a restricted tailnet or a properly secured reverse proxy; see [deployment](DEPLOY.md).

### Private access from anywhere with Tailscale

For remote access to a personal installation, install [Tailscale](https://tailscale.com/download) on the server and the devices you use, and sign them into your tailnet. Start OpenStock as above, then run this on the server:

```bash
tailscale serve --bg 3000
tailscale serve status
```

Open the HTTPS URL printed by Serve from a device in your tailnet. Serve proxies to OpenStock's loopback-only listener and keeps the URL available only to your tailnet. If Tailscale asks you to enable HTTPS for the tailnet, follow its setup prompt. To stop serving OpenStock, run `tailscale serve off`. See the [Tailscale Serve guide](https://tailscale.com/docs/features/tailscale-serve).

This is a private access model: Tailscale decides which signed-in users and devices can reach OpenStock, while the app itself has no separate user login. Anyone allowed to reach this server through your tailnet can view its dashboard and use its API, so keep tailnet membership and access rules limited to people and devices you trust. OpenStock stays bound to `127.0.0.1`; do not expose it with Tailscale Funnel or a public reverse proxy unless you first add and review an application-level authentication layer. HTTPS encrypts traffic but does not restrict who can use a public URL.

Live orders require all of the following:

- the manual account routed to the live endpoint (the default unless you set the paper URL);
- `ALPACA_ALLOW_LIVE=1`;
- a private `OPENSTOCK_ORDER_TOKEN` used to authorize live order actions.

Orders are limit-only. The per-order notional cap is $100,000; live orders also have a $300,000 UTC-day cap. Keep secrets in the ignored `.env` file and never commit them. Full settings and safety behavior are in [Configuration](docs/configuration.md).

Telegram alerts are optional. Configure `TELEGRAM_BOT_TOKEN` and `TELEGRAM_CHAT_ID`; the app runs its monitor cycle every 30 seconds, and `npm run monitor` can run one cycle manually.

## Algo Trader is the core of OpenStock and generates consistent profits for you

**Momentum Account**
  <img width="1000" alt="Algo-trader-momentum" src="https://github.com/user-attachments/assets/18e238b3-6aeb-4956-99d0-e3251dacd42d" />

**Smart Account**
  <img width="1000" alt="Algo-trader-smart" src="https://github.com/user-attachments/assets/ff2aa733-315f-4210-885a-95465ccd84fa" />

- **Equity and Options:** one Alpaca paper account with an equity coordinator and its options strategy sleeve.
- **Smart:** a separate paper account using the H20 pullback rules for SPCX and ANT, with 1D, 1W, 1M, 3M, and ALL stock-chart views and SGOV reserve handling.
- **Momentum:** a separate paper account for the quarterly basket.

These are the three Algo Trader paper accounts. The Dashboard/manual account is separate and defaults to Alpaca live. To use Equity paper for the Dashboard too, set the manual endpoint to the paper URL and copy the Equity key and secret into the manual fields in `.env`.

**Available Themes**
***Choose your favorite design with the settings button in the top right***

  <img width="1000" alt="Temes" src="https://github.com/user-attachments/assets/a21124a6-a294-47a8-bbe9-af162173262d" />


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

## Algo Trader components

The Algo Trader UI is integrated into OpenStock, but its Python workers run separately from `npm start`. Linux runs them with systemd; macOS uses per-user launchd LaunchAgents and an Eastern-time timer scheduler. Both setups include these main components:

- `equity.service` and `options.service`: long-running Equity coordinator and Options sleeve; both use the Equity account.
- `smart.timer` and `momentum-paper.timer`: scheduled paper strategies for their separate Smart and Momentum accounts.
- `health.timer`, `options-history-capture.timer`, `alpaca-equity-history-backfill.timer`, and `rotate-logs.timer`: supporting health checks, options capture, automatic Alpaca history backfill, and log housekeeping.
- `equity-research.timer`, `llm-driven.timer`, and `llm-digest.timer`: optional research/report tasks that call the configured LLM provider; some send Telegram reports.
- `theta-pipeline.timer`: remains disabled unless an active ThetaData subscription is configured.

See [Algo Trader setup](algo-trader/docs/setup.md), [macOS launchd](algo-trader/docs/macos-launchd.md), [scheduled automations](algo-trader/docs/automations.md), and [operations](algo-trader/docs/operations.md) for service dependencies, schedules, and troubleshooting.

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
