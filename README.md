# OpenStock

<img width="1000" alt="Concept artwork showing the OpenStock mobile dashboard" src="https://github.com/user-attachments/assets/64cedc0f-13f4-4e25-9e7e-cbe5a6c7e476" />

**A self-hosted Alpaca dashboard, trading journal, and paper-first algorithmic trading workspace.** See the [changelog](CHANGELOG.md) for release history.

> For research and personal use only; not investment advice. OpenStock can place orders on the Alpaca account you configure. Live trading is possible only after explicit configuration and can lose money.

[Public demo](https://demo.openstock-trading.com/) uses simulated data. See [Demo mode](docs/demo-mode.md) for the difference between the hosted demo and a local simulator.

## What OpenStock includes

- **Dashboard and Configure:** USD watchlist, Alpaca quotes and history, alert levels, one-shot alerts, and manual limit orders.
- **Trading Journal:** Alpaca balances, positions and fills alongside journal trades, capital events and performance analytics.
- **Algo Universe and Research:** the selected universe, research archives, strategy profiles and interactive equity/options research tools.
- **Algo Trader accounts:** Equity (including the options sleeve), plus separate paper accounts for Smart and Momentum. Smart trades SPCX and ANT with the H20 pullback rules; Momentum runs a quarterly basket.
- **Settings:** appearance and application preferences.

Page details: [Features](docs/features.md).

## Try it locally with simulated data

Requirements: Node.js 22 or newer, Python 3, and a C/C++ build toolchain for the native SQLite dependency.

`npm run demo` starts a local simulator with its own database and simulated order flow. It does not contact a broker or use the normal database.

```sh
git clone https://github.com/mycode42/OpenStock.git
cd OpenStock
npm ci
npm run demo
```

Open <http://127.0.0.1:3000>. Delete `data/demo/` to reset the local demo. Changing its port: `PORT=3001 npm run demo`.

## Set up the web app

The app uses Alpaca for quotes, charts, account data and manual orders. Copy the example environment file, then review it before entering credentials:

```sh
cp .env.example .env
npm start
```

**Important: the checked-in `.env.example` currently sets `ALPACA_MANUAL_BASE_URL=https://api.alpaca.markets`, the live trading endpoint.** For a safer paper setup, set it to `https://paper-api.alpaca.markets/v2` and use Alpaca paper credentials before starting. The app's code default is paper when this variable is unset, but the example file overrides that default.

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

## Optional Algo Trader setup

The Algo Trader is an optional Python subtree. It needs Python 3.12 and Poetry 2.x; its services and data pipeline are separate from the Node web process.

- **Equity and Options:** the options sleeve shares the Equity paper account.
- **Smart:** a separate paper account; H20 pullback strategy on SPCX and ANT, with idle cash managed through SGOV.
- **Momentum:** a separate paper account for the quarterly basket.

Configure the account-specific `ALPACA_EQUITY_*`, `ALPACA_SMART_*` and `ALPACA_MOMENTUM_*` credentials in the root `.env`. Keep Algo endpoints on paper. Then follow [Algo Trader setup](algo-trader/docs/setup.md), [scheduled automations](algo-trader/docs/automations.md) and [operations](algo-trader/docs/operations.md). The options sleeve and Smart/Momentum jobs must not be enabled until their required paper accounts and settings are in place.

## Documentation

- [Features](docs/features.md) · [Configuration](docs/configuration.md) · [Demo mode](docs/demo-mode.md)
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
