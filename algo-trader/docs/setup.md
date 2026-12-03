# Algo Trader setup

Part of the [OpenStock production quick start](../../README.md#production-web-app-and-algo-trader).

## Requirements

Node.js 22 or newer, Python 3.12, Poetry 2.x, and a C/C++ compiler toolchain for the optional Cython performance extensions. Python 3.13 and 3.14 are not supported yet. Automatic services are supported on Linux with systemd and macOS with launchd. Setup finds Python 3.12 on PATH and in common Homebrew/Python.org locations. On macOS, if it is missing and Homebrew is available, setup installs `python@3.12` alongside the existing Python version. On Linux or for a custom install, provide Python 3.12 or set `ALGO_PYTHON_BIN` to its executable path when running `npm start`. Poetry 2.x is installed for the current user if missing; no sudo is used.

## One-command production setup

From the repository root, install Node dependencies and start the production app:

    npm ci
    npm start

On a fresh setup, the first `npm start` creates a private root `.env` if needed and exits when the manual Alpaca credentials are missing. Add the Dashboard's paper key and secret, then run `npm start` again. That start launches the website, initializes the empty coordinator database, and sets up Algo Trader. It also starts an idempotent Alpaca daily-bar backfill using the Dashboard account's read-only data credentials. Existing `.env` files are preserved. CI does not launch persistent services.

On Linux, setup installs user-level systemd units and starts the Equity and Options daemons plus Smart, Momentum paper, health, options-history, Alpaca history-backfill, and log-rotation timers. On macOS it renders and bootstraps three LaunchAgents: Equity, Options, and the Eastern-time scheduler. Strategy daemons wait safely for their paper credentials, and account-dependent timer jobs are skipped until those credentials are available.

Configure separate Equity, Smart, and Momentum paper-account credentials in `.env` before startup so those services can connect. Equity and Options share an account; Smart and Momentum use their own accounts. Optional LLM timers remain disabled. ThetaData is optional and can be configured from the Research page. If Algo setup fails, the website stays available; resolve the setup error and rerun `npm start`.

To run only the website, use OPENSTOCK_SKIP_ALGO_SETUP=1 npm start. For Demo mode, use npm run demo; Demo does not install or start production services.

## Environment

On Linux, the systemd units read the OpenStock root `.env` through `EnvironmentFile`. On macOS, the LaunchAgent runner loads that same file before starting each process; no secrets are copied into plist files. `ALGO_TRADER_ROOT=./algo-trader` points OpenStock at this directory. See the root `.env.example` for supported variable names.

- Equity uses `ALPACA_EQUITY_API_KEY`, `ALPACA_EQUITY_API_SECRET`, and `ALPACA_EQUITY_ACCOUNT_ID`.
- The options sleeve trades in the same account and uses the same credentials. `ALPACA_OPTIONS_*` is optional and, if set, must name that account.
- Keep the Alpaca URLs on paper. They default to paper; any other endpoint is live trading and needs `ALPACA_ALLOW_LIVE=1`.

Keep `.env` out of source control.
