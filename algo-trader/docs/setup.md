# Algo Trader setup

Part of the [OpenStock production quick start](../../README.md#production-web-app-and-algo-trader).

## Requirements

Node.js 22 or newer, Python 3.12–3.14, Poetry 2.x, and a C/C++ compiler toolchain for the optional Cython performance extensions. Automatic services are supported on Linux with systemd and macOS with launchd. Windows runs the entire app inside WSL 2, so Python, Node, Poetry, the web app, and Algo services stay in one Linux environment. Setup accepts a supported Python version from PATH or common Homebrew/Python.org locations. For a custom install, set `ALGO_PYTHON_BIN` to its executable path when running `npm start`. Poetry 2.x is installed for the current user if missing. The WSL launcher uses Ubuntu packages to install a supported Python and build tools when needed, and may ask for your WSL sudo password.

## One-command production setup

On Linux and macOS, from the repository root install Node dependencies and start the production app:

    npm ci
    npm start

On Windows, install WSL 2 and an Ubuntu distribution, then run `npm start` from PowerShell in the checkout. Do not run `npm ci` in PowerShell; the WSL launcher installs Linux dependencies inside WSL.

On a fresh setup, the first `npm start` creates a private root `.env` and exits so you can add your paper account credentials. Run `npm start` again to launch the website, initialize the coordinator database, and set up Algo Trader. An existing `.env` is preserved; services start and wait safely when their own account credentials are not configured yet. Setup runs again on each `npm start`, ensuring the services and timers are enabled and started. CI does not launch persistent services.

On Linux, setup installs user-level systemd units and starts the Equity and Options daemons plus Smart, Momentum paper, health, Equity Research, options-history, Alpaca history-backfill, and log-rotation timers. It verifies that each core service and timer is active. On macOS it renders and bootstraps three LaunchAgents: Equity, Options, and the Eastern-time scheduler, then verifies they loaded. Strategy daemons wait safely for their paper credentials, and account-dependent timer jobs are skipped until those credentials are available.

Configure separate Equity, Smart, and Momentum paper-account credentials in `.env` before startup so those services can connect. Equity and Options share an account; Smart and Momentum use their own accounts. Optional LLM timers remain disabled. ThetaData is optional and can be configured from the Research page. If Algo setup fails, the website stays available; resolve the setup error and rerun `npm start`.

To run only the website, use OPENSTOCK_SKIP_ALGO_SETUP=1 npm start. For Demo mode, use npm run demo; Demo does not install or start production services.

## Windows with WSL 2

Install WSL 2 and an Ubuntu distribution once (`wsl --install` from PowerShell, then finish Ubuntu's first launch). From the Windows checkout, PowerShell `npm start` delegates the whole app to WSL. On the first WSL start, the launcher installs Node 22 and Linux npm dependencies, then installs Python 3.12–3.14 and C/C++ build tools from Ubuntu packages if needed. It may ask for your WSL sudo password. It then runs the Linux dependency setup and starts the Equity and Options daemons plus the New York time scheduler. Ubuntu 24.04 is a suitable base. Keep the `npm start` window open while using OpenStock so the WSL services and timers stay active. The Windows checkout remains the source for PowerShell `git pull` and the WSL app. PowerShell `npm ci` is not needed; the WSL launcher installs Linux dependencies automatically.

## Environment

On Linux, the systemd units read the OpenStock root `.env` through `EnvironmentFile`. On macOS, the LaunchAgent runner loads that same file before starting each process; no secrets are copied into plist files. `ALGO_TRADER_ROOT=./algo-trader` points OpenStock at this directory. See the root `.env.example` for supported variable names.

- Equity uses `ALPACA_EQUITY_API_KEY`, `ALPACA_EQUITY_API_SECRET`, and `ALPACA_EQUITY_ACCOUNT_ID`.
- The options sleeve trades in the same account and uses the same credentials. `ALPACA_OPTIONS_*` is optional and, if set, must name that account.
- Keep the Alpaca URLs on paper. They default to paper; any other endpoint is live trading and needs `ALPACA_ALLOW_LIVE=1`.

Keep `.env` out of source control.
