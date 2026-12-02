# Monitoring

The OpenStock web service runs the dashboard monitor cycle every 30 seconds when the Alpaca account is configured. The same cycle can be run once from the checkout with npm run monitor. Deployment and logs are covered in [DEPLOY.md](../DEPLOY.md).

## One monitor cycle

The cycle is implemented in lib/monitor-cycle.js and uses the watchlist and Alpaca quote client:

1. Read enabled watchlist symbols and active alert levels.
2. Fetch current quotes with bounded concurrency and a cycle deadline.
3. Compare BUY levels with the ask and SELL levels with the bid. SELL alerts require an open Alpaca position.
4. Retire each level when its alert is queued, so repeated polling does not create repeat alerts for the same episode.
5. Send queued Telegram notifications through a durable outbox and preserve ambiguous sends for review rather than automatically sending them twice.

A symbol/provider failure is isolated where possible; it does not silently convert missing data into a trigger. The live-price API is display-only and is not a substitute for the monitor.

Run one cycle manually:

```sh
npm run monitor
npm run monitor -- --help
```

The service loop uses a fixed 30-second cadence. MONITORING_CRON is not a supported application setting.

## Alert levels

- Each level is independently one-shot. Rearm a retired level explicitly in Configure or through the alert API.
- An ambiguous Telegram send remains frozen for review; it is not automatically duplicated.
- The alert-level records are authoritative. Legacy trigger_state and stock-level thresholds remain only for compatibility.

## Journal and chart history

Journal positions and SELL eligibility are derived from the Alpaca account. Alpaca supplies quote and chart-history data. Historical chart requests may be backfilled with a delay to avoid unnecessary provider load. See [Performance data](performance-data.md) for how account snapshots and journal analytics are stored.

---
