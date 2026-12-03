# Algo Trader setup

Part of the [OpenStock README](../../README.md#algo-trader-part-of-openstock-optional).

## Requirements

Python 3.12, Poetry 2.x, and a C/C++ compiler toolchain to build the optional Cython performance extensions. Python 3.13 is not supported yet. Automatic services are supported on Linux with systemd and macOS with launchd.

## One command

```sh
scripts/setup.sh                           # install Python dependencies and render OS-native user services
```

The setup script installs Python dependencies and renders user-level service definitions without root. On Linux it writes systemd units to `~/.config/systemd/user`; on macOS it writes three LaunchAgents to `~/Library/LaunchAgents` (the two daemons and one timezone-aware timer scheduler). It does not start services or create `.env`. Review `.env` and the service commands before enabling anything. See [Operations](operations.md), [macOS launchd](macos-launchd.md), and [Scheduled automations](automations.md).

## Environment

On Linux, the systemd units read the OpenStock root `.env` through `EnvironmentFile`. On macOS, the LaunchAgent runner loads that same file before starting each process; no secrets are copied into plist files. `ALGO_TRADER_ROOT=./algo-trader` points OpenStock at this directory. See the root `.env.example` for supported variable names.

- Equity uses `ALPACA_EQUITY_API_KEY`, `ALPACA_EQUITY_API_SECRET`, and `ALPACA_EQUITY_ACCOUNT_ID`.
- The options sleeve trades in the same account and uses the same credentials. `ALPACA_OPTIONS_*` is optional and, if set, must name that account.
- Keep the Alpaca URLs on paper. They default to paper; any other endpoint is live trading and needs `ALPACA_ALLOW_LIVE=1`.

Keep `.env` out of source control.
