# Configuration

OpenStock reads `.env` in the repository root by default. The first `npm start` creates it with private permissions when absent and pauses for the manual account credentials. Relative paths resolve from the repository root. Set `OPENSTOCK_CONFIG_FILE` to use a different environment file.

## Manual Alpaca account

| Variable | Runtime default | Purpose |
|---|---|---|
| **ALPACA_MANUAL_API_KEY** / **ALPACA_MANUAL_API_SECRET** | empty | Credentials for Dashboard quotes and manual orders. The manual account is separate from Algo Trader paper accounts. If either is missing, `npm start` creates `.env` if needed and exits with setup instructions. |
| **ALPACA_MANUAL_BASE_URL** | https://api.alpaca.markets/v2 | Manual account Trading API endpoint. Live is the default when unset; set the paper URL explicitly to use paper credentials. |
| **ALPACA_DATA_FEED** | sip | Preferred Alpaca stock-data feed; IEX may be used when SIP access is denied. |
| **ALPACA_ALLOW_LIVE** | unset | Must be 1 to authorize live order actions. |
| **OPENSTOCK_ORDER_TOKEN** | empty | Additional authorization for live orders. Keep it private. |
| **ORDER_NOTIONAL_USD** | 250 | Default amount requested for a manual BUY limit order. |

The manual/Dashboard account defaults to the live Alpaca endpoint and uses its own credentials. The three Algo Trader accounts remain paper: Equity (including Options), Smart, and Momentum. To use Equity paper for the Dashboard too, set ALPACA_MANUAL_BASE_URL to https://paper-api.alpaca.markets/v2 and copy the Equity key and secret into the manual fields. Selecting the live endpoint does not authorize orders: live orders also require ALPACA_ALLOW_LIVE=1 and the order token, are limit-only, and have a $100,000 per-order and $300,000 per-UTC-day cap.

The Dashboard uses the credentials in ALPACA_MANUAL_API_KEY and ALPACA_MANUAL_API_SECRET. Keep them separate from the Algo Trader's ALPACA_EQUITY_* paper credentials unless you explicitly set the manual endpoint to paper and choose to share that account. An account ID is not required.

## Optional Algo Trader accounts

Keep all Algo Trader endpoints on Alpaca paper. Configure their credentials separately from the manual/Dashboard account:

| Variables | Use |
|---|---|
| **ALPACA_EQUITY_API_KEY**, **ALPACA_EQUITY_API_SECRET**, **ALPACA_EQUITY_ACCOUNT_ID** | Equity coordinator and its options strategy family. |
| **ALPACA_OPTIONS_ACCOUNT_ID** and optional **ALPACA_OPTIONS_*** overrides | If supplied, the options account must be the same account as Equity. |
| **ALPACA_SMART_API_KEY**, **ALPACA_SMART_API_SECRET**, **ALPACA_SMART_ACCOUNT_ID** | Smart standalone paper account. |
| **ALPACA_MOMENTUM_API_KEY**, **ALPACA_MOMENTUM_API_SECRET**, **ALPACA_MOMENTUM_ACCOUNT_ID** | Momentum standalone paper account. |

Base URLs default to their Alpaca paper endpoints. Smart and Momentum each require their own paper account. See [Algo Trader setup](../algo-trader/docs/setup.md) before enabling services.

## App and notifications

| Variable | Default | Purpose |
|---|---|---|
| **DATABASE_PATH** | database/openstock.db | SQLite database path. Relative paths resolve from the checkout root. |
| **PORT** | 3000 | HTTP port. The server binds to 127.0.0.1 only. |
| **TELEGRAM_BOT_TOKEN**, **TELEGRAM_CHAT_ID** | empty | Optional monitor-alert delivery. |
| **OPENSTOCK_TRUST_PROXY** | unset | Set to 1 only behind a trusted reverse proxy that overwrites client-supplied X-Forwarded-Host and X-Forwarded-Proto. The same flag lets the demo key rate limits by Cloudflare `CF-Connecting-IP` when the TCP connection comes from loopback. Without it, a forged `CF-Connecting-IP` is ignored and the request is counted by socket address. `npm run demo` defaults this to 1 and honours an explicit value. |
| **OPENSTOCK_PUBLIC_DEMO** | unset | Set to 1 on the hosted demo so every mutating API call is refused and visitors cannot persist edits in the shared demo database. |
| **OPENSTOCK_DEMO_MODE** | unset | Set to 1 to run the simulated demo against `data/demo/`. |
| **ALGO_TRADER_ROOT** | ./algo-trader | Optional path override for the Algo Trader subtree. |

The application has no user-login layer. Loopback-only listening is the default security boundary; restrict remote access with a private network or add a reviewed authentication layer at a trusted proxy.

## Research providers

The optional Algo research jobs may use THETA_DATA_API_KEY and one of OPENAI_API_KEY, ANTHROPIC_API_KEY, GROQ_API_KEY, DEEPSEEK_API_KEY or GOOGLE_API_KEY, depending on the selected provider. LLM_PROVIDER and LLM_MODEL select the provider/model where configured. These keys are not needed for the web app, Journal or basic account views. Never put credentials in docs, logs or commits.

## Prices and account data

Alpaca supplies quotes and price history. The Dashboard's live-price endpoint is display-only; it does not write watchlist, alert, history or equity-snapshot state. BUY threshold evaluation uses the ask and SELL evaluation uses the bid. Displayed amounts are rounded; stored and calculated values retain their available precision.

For the supported setup workflow, see [README](../README.md). For deployment and remote access, see [DEPLOY.md](../DEPLOY.md).

---
