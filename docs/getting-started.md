# Getting started

This walkthrough sets up a separate live manual/Dashboard account alongside the Algo Trader's paper accounts. Live order actions remain locked until explicitly authorized.

## 1. Install OpenStock

Requirements: Node.js 22 or newer and a C/C++ build toolchain for the native SQLite dependency.

```sh
git clone https://github.com/mycode42/OpenStock.git
cd OpenStock
npm ci
```

## 2. Configure accounts and start

Run `npm start` once. If manual credentials are missing, OpenStock creates a private `.env` if needed, prints what to add, and exits. Edit `.env`, then run `npm start` again.

Set `ALPACA_MANUAL_API_KEY` and `ALPACA_MANUAL_API_SECRET` to the separate account you use for Dashboard data and manual trading. Its endpoint defaults to live. The Equity, Smart and Momentum Algo accounts use their own paper credentials. To use Equity paper for the Dashboard, explicitly set `ALPACA_MANUAL_BASE_URL=https://paper-api.alpaca.markets/v2` and copy the Equity key and secret into the manual fields.

Live orders remain disabled unless you explicitly set `ALPACA_ALLOW_LIVE=1` and configure `OPENSTOCK_ORDER_TOKEN`. See [configuration](configuration.md) for the remaining order limits and safeguards.

## 3. Verify the Dashboard

Open <http://127.0.0.1:3000>. The server listens locally and has no application login; keep it on a trusted machine or use restricted private access. See [deployment](../DEPLOY.md) for remote access guidance.

With working manual credentials, the Dashboard shows account data and the Alpaca watchlist. A fresh database starts with an empty watchlist; add only symbols you intend to monitor. Setup does not create alert levels or orders.

![Fresh production dashboard with the default empty-watchlist card](screenshots/getting-started-watchlist.png)

For simulated data, run `npm run demo`. It uses a separate database and never contacts Alpaca.

![OpenStock's isolated simulated demo dashboard with sample watchlist and alerts](screenshots/getting-started-demo.png)

## 4. Optional: configure Telegram notifications

Notifications are optional. To enable them, set `TELEGRAM_BOT_TOKEN` and `TELEGRAM_CHAT_ID` in `.env`, then restart. Until configured, alert delivery is unavailable; the app will not place an order just because Telegram is missing.

## Troubleshooting

- **Setup prompt appears:** confirm the manual-account key and secret are present in `.env`, then run `npm start` again. A Demo banner appears only after `npm run demo`.
- **No prices or account details:** verify the selected account's credentials and endpoint. The dashboard will not invent broker data.
- **Need remote access:** use a restricted tailnet or properly secured reverse proxy. Do not make the unauthenticated app public.
- **Need a separate Dashboard account:** configure distinct `ALPACA_MANUAL_*` credentials and the correct endpoint; see [Configuration](configuration.md).

For detailed settings, see [Configuration](configuration.md), [Features](features.md), and [Deployment](../DEPLOY.md).
