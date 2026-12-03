# OpenStock

  <img width="1000" alt="Concept artwork showing the OpenStock mobile dashboard" src="https://github.com/user-attachments/assets/64cedc0f-13f4-4e25-9e7e-cbe5a6c7e476" />

**A self-hosted Alpaca dashboard, trading journal, and paper-first algorithmic trading workspace.** See the [changelog](CHANGELOG.md) for release history.

> For research and personal use only; not investment advice. OpenStock can place orders on the Alpaca account you configure. Live trading is possible only after explicit configuration and can lose money.

**[Public demo](https://demo.openstock-trading.com/) uses simulated data.**

See [Demo mode](docs/demo-mode.md) for the difference between the hosted demo and a local simulator.

## Quick start: Demo and Production run

For the web app, install Node.js 22 or newer and a C/C++ build toolchain for its native SQLite dependency. A complete production setup with the Algo Trader also needs Python 3.12 and Poetry 2.x. Automatic Algo Trader services are supported on Linux (systemd) and macOS (launchd).

### Demo

`npm run demo` starts an isolated local simulator with its own database and simulated order flow. It does not contact a broker or use the normal database.

```sh
git clone https://github.com/mycode42/OpenStock.git
cd OpenStock
npm ci
npm run demo
```

Open <http://127.0.0.1:3000>. Delete `data/demo/` to reset the local demo. Change its port with `PORT=3001 npm run demo`.

### Production: web app and Algo Trader

Install Node.js 22 or newer, Python 3.12, and a C/C++ build toolchain for the native SQLite and optional Python extensions. On macOS, install Command Line Tools if needed. The first production start installs Poetry 2.x for your user if it is missing, installs the Algo Trader Python dependencies, and creates/starts the supported user-level services and timers on Linux (systemd) or macOS (launchd). No root access is used.

    git clone https://github.com/mycode42/OpenStock.git
    cd OpenStock
    npm ci
    npm start

#### Step 1 — start OpenStock and its service framework

npm start starts the production website immediately while Algo Trader setup runs alongside it. On first start, an empty .env is created with private file permissions if one does not already exist; existing configuration is never overwritten. Poetry 2.x is installed automatically for the current user when needed, then the Algo Trader environment and OS service definitions are installed and activated.

The site starts in production/setup-required mode, not Demo mode. The Equity and Options daemons plus the core paper-strategy and support timers are brought up. Without the relevant paper credentials, daemons stay idle and account-dependent timer jobs are safely skipped; they do not fall back to simulated or live trading. The first-run popup confirms the website's production/setup status and summarizes its app-managed services. The terminal reports when the Algo Trader daemons and timers have been activated. CI installs and tests the Node and Python components, but does not start persistent services. If Algo setup fails, the website remains available and the setup error is printed in the terminal; resolve it and rerun npm start.

On macOS, launchd agents run in your logged-in user session and the Mac must be awake for scheduled jobs. On Linux, systemd user services require a running user manager; enable user lingering if they should continue after logout. For a website-only start, use OPENSTOCK_SKIP_ALGO_SETUP=1 npm start.

#### Step 2 — add paper credentials

With the website and service framework already running, edit .env and add the paper credentials for the accounts you want enabled. Follow the [Getting started tutorial](docs/getting-started.md) for the complete account mapping. OpenStock's Algo Trader has three paper accounts: Equity (also used by the Options sleeve), Smart, and Momentum. For a new setup, the Dashboard/manual account defaults to sharing the Equity paper account: copy the Equity paper key and secret into the manual-account fields. A separate Dashboard connection can use an available paper account, or a deliberately configured live account; live trading is not the default and requires the safeguards described below.

Keep every Algo Trader endpoint on paper. Leave credentials blank for strategies you do not want to activate. Optional LLM/report timers can incur provider costs or send Telegram messages; they stay disabled unless explicitly enabled. ThetaData requires an active subscription and is also opt-in. After editing .env, stop the current npm start process with Ctrl-C and run npm start again so the daemons and scheduler load the new environment. Services and timers are user-level OS jobs and remain managed independently of the website process. See [Algo Trader setup](algo-trader/docs/setup.md), [macOS launchd](algo-trader/docs/macos-launchd.md), [scheduled automations](algo-trader/docs/automations.md), and [operations](algo-trader/docs/operations.md) for details.

For simulated data, explicitly run npm run demo; it uses an isolated database and does not contact a broker. See [Demo mode](docs/demo-mode.md) for details.

## Production configuration and security

The app uses Alpaca for quotes, charts, account data and manual orders. To share the Equity paper account with the Dashboard/manual account, copy the Equity paper key and secret to `ALPACA_MANUAL_API_KEY` and `ALPACA_MANUAL_API_SECRET` in `.env`; the app does not copy credentials automatically. For a separate Dashboard connection, set distinct manual credentials and its endpoint explicitly. Keep live Dashboard credentials separate from all Algo Trader paper-account variables.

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

## Algo Trader components

The Algo Trader UI is integrated into OpenStock, but its Python workers run separately from `npm start`. Linux runs them with systemd; macOS uses per-user launchd LaunchAgents and an Eastern-time timer scheduler. Both setups include these main components:

- `equity.service` and `options.service`: long-running Equity coordinator and Options sleeve; both use the Equity account.
- `smart.timer` and `momentum-paper.timer`: scheduled paper strategies for their separate Smart and Momentum accounts.
- `health.timer`, `options-history-capture.timer`, and `rotate-logs.timer`: supporting health checks, options history capture, and log housekeeping.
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
