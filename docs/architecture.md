# Architecture and development

The repository contains a Node.js web app and an optional Python Algo Trader subtree. Deployment guidance is in [DEPLOY.md](../DEPLOY.md); the user-facing setup is in the [README](../README.md).

## Components

| Path | Responsibility |
|---|---|
| server.js, server/routes/ | Express 5 application, route registration, demo-mode selection and loopback listener. |
| lib/ | Alpaca clients, quotes, monitoring, order guards, analytics and chart-history work. |
| database/ | SQLite access and ordered migrations. Applied migrations are append-only. |
| scripts/ | One-shot monitor, demo launcher, migration and maintenance utilities. |
| www/ | Browser UI as native JavaScript modules; www/app.js boots page routing. |
| server/algo-trader/ | Node-side readers and response builders for Algo Trader state. |
| algo-trader/ | Separate Python strategy services, research, settings and scheduled jobs. |
| test/ | Node built-in test-runner suites using temporary databases and mocked providers. |

The Node service serves the browser UI and API, and runs the configured dashboard monitor cycle. It uses one SQLite database for watchlist, journal and application state. Demo mode is selected when the manual Alpaca credentials are missing; npm run demo explicitly selects the isolated simulator database and fake broker.

The Algo Trader Python processes are separate user services/timers. They use their own files and data under algo-trader/data; the Node routes expose selected account, research and history information to the UI. Equity and its options sleeve share an Alpaca account. Smart and Momentum are independent paper accounts. The recommended new setup configures the Dashboard with the same Equity paper credentials; a separate manual account is optional.

## Security boundaries

The HTTP listener binds to 127.0.0.1. There is no app-level user login, so remote access must be restricted by the network or an authenticated proxy. Mutating API requests require a same-origin Origin header. Live order actions additionally require explicit live authorization and the configured order token. See [Configuration](configuration.md) and [API](api.md).

## Development

Node.js 22 or newer is required. Install dependencies with npm ci. For code changes, run:

```sh
npm test
npm run check
```

The Algo Trader has a separate Python 3.12/Poetry test and setup workflow. See its [setup guide](../algo-trader/docs/setup.md).

---
