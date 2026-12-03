# Algo Trader setup

Part of the [OpenStock production quick start](../../README.md#production-web-app-and-algo-trader).

## Requirements

Node.js 22 or newer, Python 3.12, Poetry 2.x, and a C/C++ compiler toolchain for the optional Cython performance extensions. Python 3.13 is not supported yet. Automatic services are supported on Linux with systemd and macOS with launchd. The OpenStock production launcher installs Poetry 2.x for the current user if it is missing; it does not use sudo. Python 3.12 and curl must be available for this bootstrap.

## One-command production setup

From the repository root, install Node dependencies and start the production app:

    npm ci
    npm start

The website starts immediately while Algo Trader setup runs concurrently. Setup creates an empty root .env with private permissions only when absent, installs Poetry if needed, creates the Python environment, installs the Algo Trader dependencies, renders the OS-native definitions, and activates the supported services and core timers. Existing .env files are preserved. CI installs and tests the Python and Node projects, but intentionally does not launch persistent services.

On Linux, setup installs user-level systemd units and starts the Equity and Options daemons plus Smart, Momentum paper, health, options-history, and log-rotation timers. On macOS it renders and bootstraps three LaunchAgents: Equity, Options, and the Eastern-time scheduler. The daemons wait safely for their corresponding paper credentials; timer jobs that need an account are skipped until those credentials are available. With no keys configured, this setup does not make broker requests or place orders.

After the website and service framework are up, configure paper credentials in the root .env as [described in the Getting started tutorial](../../docs/getting-started.md). Restart the running OpenStock launcher (Ctrl-C, then npm start) to make the daemons and scheduler reload the file. Optional LLM/report timers and ThetaData remain disabled unless explicitly enabled. If Algo setup fails, the website stays available; resolve the setup error and rerun npm start.

To run only the website, use OPENSTOCK_SKIP_ALGO_SETUP=1 npm start. For Demo mode, use npm run demo; Demo does not install or start production services.

## Environment

On Linux, the systemd units read the OpenStock root `.env` through `EnvironmentFile`. On macOS, the LaunchAgent runner loads that same file before starting each process; no secrets are copied into plist files. `ALGO_TRADER_ROOT=./algo-trader` points OpenStock at this directory. See the root `.env.example` for supported variable names.

- Equity uses `ALPACA_EQUITY_API_KEY`, `ALPACA_EQUITY_API_SECRET`, and `ALPACA_EQUITY_ACCOUNT_ID`.
- The options sleeve trades in the same account and uses the same credentials. `ALPACA_OPTIONS_*` is optional and, if set, must name that account.
- Keep the Alpaca URLs on paper. They default to paper; any other endpoint is live trading and needs `ALPACA_ALLOW_LIVE=1`.

Keep `.env` out of source control.
