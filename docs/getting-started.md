# Getting started

This walkthrough sets up OpenStock with Alpaca paper credentials.

## 1. Install OpenStock

Requirements: Node.js 22 or newer and a C/C++ build toolchain for the native SQLite dependency.

```sh
git clone https://github.com/mycode42/OpenStock.git
cd OpenStock
npm ci
```

## 2. Configure paper credentials and start

Run `npm start` once. If manual credentials are missing, OpenStock creates a private `.env` if needed, prints what to add, and exits. Edit `.env`, then run `npm start` again.

For the recommended setup, copy the Equity paper API key and secret into both the `ALPACA_EQUITY_API_KEY` / `ALPACA_EQUITY_API_SECRET` fields and the `ALPACA_MANUAL_API_KEY` / `ALPACA_MANUAL_API_SECRET` fields. Keep the endpoints on Alpaca paper. This lets the Dashboard share Equity; separate Dashboard credentials are optional.

Do not enable live mode for this setup. Live trading requires additional safeguards; see [configuration](configuration.md).

## 3. Verify the Dashboard

Open <http://127.0.0.1:3000>. The server listens locally and has no application login; keep it on a trusted machine or use restricted private access. See [deployment](../DEPLOY.md) for remote access guidance.

With working manual credentials, the Dashboard shows account data and the Alpaca watchlist. A fresh database starts with an empty watchlist; add only symbols you intend to monitor. Setup does not create alert levels or orders.

![Fresh production dashboard with the default empty-watchlist card](screenshots/getting-started-watchlist.png)

For simulated data, run `npm run demo`. It uses a separate database and never contacts Alpaca.

![OpenStock's isolated simulated demo dashboard with sample watchlist and alerts](screenshots/getting-started-demo.png)

## 4. Optional: configure Telegram notifications

Notifications are optional. To enable them, set `TELEGRAM_BOT_TOKEN` and `TELEGRAM_CHAT_ID` in `.env`, then restart. Until configured, alert delivery is unavailable; the app will not place an order just because Telegram is missing.

## Troubleshooting

- **Setup prompt appears:** confirm the manual-account paper key and secret are present in `.env`, then run `npm start` again. A Demo banner appears only after `npm run demo`.
- **No prices or account details:** verify the selected account's credentials and paper endpoint. The dashboard will not invent broker data.
- **Need remote access:** use a restricted tailnet or properly secured reverse proxy. Do not make the unauthenticated app public.
- **Need a separate Dashboard account:** configure distinct `ALPACA_MANUAL_*` credentials and the correct endpoint; see [Configuration](configuration.md).

For detailed settings, see [Configuration](configuration.md), [Features](features.md), and [Deployment](../DEPLOY.md).
