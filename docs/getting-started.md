# Getting started

This walkthrough creates a fresh, paper-first OpenStock install and verifies which Alpaca account the Dashboard will use before you add alerts or place any orders.

## 1. Install OpenStock

Requirements: Node.js 22 or newer and a C/C++ build toolchain for the native SQLite dependency.

```sh
git clone https://github.com/mycode42/OpenStock.git
cd OpenStock
npm ci
cp .env.example .env
```

Open `.env` in a text editor. The example defaults the Dashboard/manual account to Alpaca paper. Keep the Equity, Smart, and Momentum endpoints on paper for this tutorial.

## 2. Choose which Alpaca account the dashboard uses

Alpaca currently allows each user up to three paper-trading accounts and one live trading account ([Alpaca account FAQ](https://alpaca.markets/learn/live-trading-account-us-resident)). OpenStock's Equity, Smart, and Momentum strategy accounts use the three paper accounts. The Dashboard uses a separately configured manual broker connection. **For a safe new setup, use the Equity paper account for the Dashboard too.**

Copy the Equity paper API key and secret into both the `ALPACA_EQUITY_API_KEY` / `ALPACA_EQUITY_API_SECRET` fields and the `ALPACA_MANUAL_API_KEY` / `ALPACA_MANUAL_API_SECRET` fields. Keep both base URLs set to Alpaca's paper endpoint. This makes the Dashboard share Equity; OpenStock does not silently copy or substitute credentials at runtime.

If you need truly separate Dashboard holdings and orders, use distinct manual-account credentials. You can select one of the paper accounts if available. If all three paper accounts are already allocated and you still require a separate account, that means configuring the Dashboard against a live account—with live safeguards explicitly enabled. OpenStock does not create an extra Alpaca account for you.

Do not enable live mode for this tutorial. Live trading requires the live endpoint, `ALPACA_ALLOW_LIVE=1`, and a private `OPENSTOCK_ORDER_TOKEN`; review the [configuration and safety notes](configuration.md) first.

## 3. Start the app

```sh
npm start
```

Open <http://127.0.0.1:3000>. The web server is local-only by default and has no application login; keep it on a trusted machine or put it behind restricted private access. Do not expose it directly to the public internet. See [deployment](../DEPLOY.md) for private remote access.

Without credentials, `npm start` opens in setup-required mode: it does not simulate prices or contact a broker. The startup dialog lists the OpenStock services and timers that are active or waiting. Add valid paper keys to `.env` and restart. For simulated data, explicitly run `npm run demo`; it uses its own database and never contacts Alpaca.

## 4. Verify the Dashboard watchlist

With working manual-account credentials, the Dashboard shows account data and symbols in the Alpaca watchlist. A fresh database starts with an empty watchlist and shows an Add a stock card on Dashboard and an empty-watchlist line in Configure. Both disappear when a stock is added. Add alert levels deliberately; setup does not create Alpaca alert levels or orders.

On a fresh production start without credentials, OpenStock shows a first-run dialog with the services and timers managed by this app process. The monitor and account snapshots wait for credentials; the demo simulator is not started. The screenshot was captured from an isolated instance with no credentials or account data.

![OpenStock first-run setup dialog showing app-managed services and waiting timers](screenshots/getting-started-fresh-setup.png)

Dismiss the dialog to see the empty Dashboard card. It suggests SPCX and ANT as examples, but does not add stocks, invent prices, or contact Alpaca.

![Fresh production dashboard with the default empty-watchlist card](screenshots/getting-started-watchlist.png)

Configure shows a corresponding empty-list line; both prompts disappear when stocks are added. Without credentials, Configure also explains why adding is unavailable.

![Configure page showing the empty-watchlist line and paper-account setup prompt](screenshots/getting-started-configure-empty.png)

To explore a populated sample without broker credentials, run `npm run demo` in another terminal. It uses a separate simulated database and sample holdings/alerts; it never contacts Alpaca. This preview is intentionally different from the empty first-run database above.

![OpenStock's isolated simulated demo dashboard with sample watchlist and alerts](screenshots/getting-started-demo.png)

**The empty-state prompt is not a seeded stock list:** add only symbols you intend to monitor. `npm run demo` remains a separate simulated preview.

## 5. Optional: configure Telegram notifications

Notifications are optional. To enable them, set `TELEGRAM_BOT_TOKEN` and `TELEGRAM_CHAT_ID` in `.env`, then restart. Until configured, alert delivery is unavailable; the app will not place an order just because Telegram is missing.

## Troubleshooting

- **Setup-required dialog appears:** confirm the manual-account paper key/secret are present and spelled correctly. Restart after editing `.env`. A Demo banner is expected only after `npm run demo`.
- **No prices or account details:** verify the selected account's credentials and paper endpoint. The dashboard will not invent broker data.
- **Need remote access:** use a restricted tailnet or properly secured reverse proxy. Do not make the unauthenticated app public.
- **Need a separate Dashboard account:** configure distinct `ALPACA_MANUAL_*` credentials and the correct endpoint; see [Configuration](configuration.md).

For detailed settings, see [Configuration](configuration.md), [Features](features.md), and [Deployment](../DEPLOY.md).
