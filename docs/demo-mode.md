# Demo mode

OpenStock has two demo paths. Neither submits orders to Alpaca, but only the dedicated local simulator is safe for trying the full order flow.

## Local simulator

Run:

```sh
npm run demo
```

This starts the normal web interface against simulated quotes, account data and fills. The simulator accepts supported limit-order actions locally; it does not send broker requests. It uses a separate SQLite database at data/demo/openstock.db, leaving the configured account database untouched. Delete data/demo/ to reset the simulator.

The demo includes watchlist alerts, journal activity and simulated Algo Trader views, including Smart SPCX/ANT examples. Research jobs that write files or depend on scheduled system services are disabled. Examples, quotes, orders and results are not live market or account data.

## Starting the app without Alpaca credentials

If either manual Alpaca credential is missing, `npm start` creates `.env` if needed, prints setup instructions, and exits before launching the app. Add the paper credentials and run it again. Use `npm run demo` when you want a disposable database and to exercise the local simulated order flow.

Once the app is running, check its current mode and missing setup through `GET /api/demo-status`.

## Hosted demo

The public demo runs with simulated data. Its operator may disable changes or research actions; it is not a private account and must not be used for credentials or real account data. Use the local simulator above for development and order-flow testing.

---
