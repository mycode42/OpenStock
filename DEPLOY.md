# Deploying OpenStock

This guide covers the Node web app on a single Linux host, running as a systemd user service. For the demo and paper/live configuration warning, start with the [README](README.md) and [Configuration](docs/configuration.md).

## Requirements

- Node.js 22 or newer.
- Python 3, make and a C/C++ toolchain for better-sqlite3 installation.
- An Alpaca account only if you want live/paper broker data. Telegram is optional.
- A Linux user account to own the checkout and user services.

## Install and configure

```sh
git clone https://github.com/mycode42/OpenStock.git
cd OpenStock
npm ci
cp .env.example .env
```

Review .env before adding credentials. The manual/Dashboard account defaults to the live endpoint and uses its own API key and secret; Equity, Smart and Momentum Algo accounts remain on paper. To use paper for Dashboard/manual trading, set ALPACA_MANUAL_BASE_URL to https://paper-api.alpaca.markets/v2 and use paper keys. Live orders remain disabled until ALPACA_ALLOW_LIVE=1 and a private OPENSTOCK_ORDER_TOKEN are configured; live orders also face the $100,000 per-order and $300,000 per-UTC-day caps.

The app reads .env from the checkout root. Keep it private and out of source control. DATABASE_PATH defaults to database/openstock.db and PORT to 3000. The server binds to 127.0.0.1 only and does not provide application login.

You can initialize and smoke-test the installation in the foreground:

```sh
npm start
```

In another terminal, check http://127.0.0.1:3000/health. Stop the foreground server before enabling the service, so two app processes do not compete for the same database.

## Run as a systemd user service

The template in ops/systemd/user/openstock.service is the source of truth. It runs the web app and its 30-second monitor cycle as the invoking user; no separate Node monitor service is needed.

```sh
scripts/install-user-units.sh
systemctl --user enable --now openstock.service
systemctl --user status openstock.service
```

On a server that should keep the user service running after logout and reboot, configure systemd lingering for the service account with your system administrator. Do not run the app as root unless your deployment specifically requires it.

The optional Algo Trader has separate Python services/timers and a separate setup process. Follow [Algo Trader setup](algo-trader/docs/setup.md), [automations](algo-trader/docs/automations.md) and [operations](algo-trader/docs/operations.md); do not enable order-capable jobs until their paper accounts and settings are verified.

## Remote access

The app remains loopback-only. Prefer a private network such as a restricted Tailscale tailnet. The app itself has no user login: every device/user that can reach the service can use its pages and API. Keep access restricted, and do not publish it through a public tunnel or reverse proxy without adding and reviewing application-level authentication.

Behind a trusted reverse proxy, set OPENSTOCK_TRUST_PROXY=1 only if it overwrites incoming X-Forwarded-Host and X-Forwarded-Proto. The Origin must match the externally visible origin. Cloudflare visitor headers such as CF-Connecting-IP are trusted for demo rate limiting only when OPENSTOCK_TRUST_PROXY=1 and the TCP connection comes from loopback. Without that flag, a forged CF-Connecting-IP is ignored and the request is counted by socket address. Mutating API requests are protected by a same-origin check, not by user authentication. HTTPS encrypts connections but does not decide who is authorized to use the app.

## Logs and health

```sh
systemctl --user status openstock.service
journalctl --user -u openstock.service -n 100 --no-pager
journalctl --user -u openstock.service -f
curl -fsS http://127.0.0.1:3000/health
```

Run a single monitor cycle with npm run monitor. The service runs its own monitor loop. See [Monitoring](docs/monitoring.md) for alert/outbox behavior.

## Back up and update

Stop or otherwise quiesce writes before copying a SQLite database. Prefer SQLite's backup command over copying a database file while it is open:

```sh
sqlite3 database/openstock.db ".backup 'openstock-backup.db'"
```

Store backups outside the repository and protect them as account data. Do not commit the database, logs, .env, or broker/session credentials.

For a code update, pull the intended revision, install locked dependencies, run checks, then restart only this service during a deployment window:

```sh
git pull --ff-only
npm ci
npm run check
npm test
systemctl --user restart openstock.service
systemctl --user is-active openstock.service
```

For live trading, add npm run audit:prod to the pre-deploy checks. Keep the database path and environment file unchanged so the service continues using its existing state.

---
