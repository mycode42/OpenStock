# Algo Trader setup

Part of the [OpenStock README](../../README.md#algo-trader-part-of-openstock-optional).

## Requirements

Python 3.12, Poetry, and a C compiler toolchain to build the optional Cython performance extensions (for example, `build-essential` on Debian/Ubuntu). Python 3.13 is not supported yet.

## One command

```sh
scripts/setup.sh                           # poetry install and the user systemd units
```

`scripts/setup.sh` installs the Python dependencies, renders the two systemd user units into `~/.config/systemd/user` (no root), It does not touch the scheduled automations, which are managed with `openclaw automations` (see [automations](automations.md)). It does not start the services and does not create `.env`. Start them with `systemctl --user enable --now equity options`; see [Operations](operations.md). The automation installer is described in [Scheduled automations](automations.md).

## Environment

The live systemd units read the OpenStock root `.env` (the `EnvironmentFile` in the rendered units), so the Algo keys belong there, not in a second file. `ALGO_TRADER_ROOT=./algo-trader` in that file points OpenStock at this directory. The variable names are in `algo-trader/.env.example`.

- Equity uses `ALPACA_EQUITY_API_KEY`, `ALPACA_EQUITY_API_SECRET`, and `ALPACA_EQUITY_ACCOUNT_ID`.
- The options sleeve trades in the same account and uses the same credentials. `ALPACA_OPTIONS_*` is optional and, if set, must name that account.
- Keep the Alpaca URLs on paper. They default to paper; any other endpoint is live trading and needs `ALPACA_ALLOW_LIVE=1`.

Keep `.env` out of source control.
