# macOS launchd services

The Algo Trader supports macOS through user LaunchAgents. It does not install privileged system LaunchDaemons. LaunchAgents are active in the logged-in user's GUI session; a Mac that sleeps or is shut down cannot run trading or scheduled jobs. The scheduler intentionally skips timer slots missed during sleep rather than running them late.

## Install and start

From the OpenStock repository root, run the normal setup:

    npm start

After the manual/Dashboard credentials are in `.env`, `npm start` installs Algo Trader dependencies, initializes the coordinator database, writes the three LaunchAgents under `~/Library/LaunchAgents`, and loads or restarts Equity, Options, and the scheduler. The manual account defaults to live while live orders stay locked until explicitly authorized. The Equity and Options agents wait safely until their separate `ALPACA_EQUITY_*` paper-account credentials are configured. Smart and Momentum use their own paper-account credentials. Keep strategy endpoints on paper.

The scheduler starts the read-only Alpaca daily-bar backfill when the Dashboard credentials are available, then refreshes it on weekdays after market close. It reloads account credentials from `.env` while running. If setup was skipped with `OPENSTOCK_SKIP_ALGO_SETUP=1`, run `algo-trader/scripts/setup.sh` from the repository root to install and start the agents.

The equity and options daemons are long-running. Scheduled jobs are dispatched by the scheduler agent from the existing ops/systemd/*.timer and matching service templates. The scheduler uses America/New_York, independent of the Mac's configured time zone. Native launchd calendar intervals use the host-local time zone, which is why the timers are evaluated by this single scheduler rather than translated directly into local-time plist schedules.

## Default and optional jobs

By default, the scheduler includes health checks, Smart and Momentum paper strategy jobs, options history capture, an Alpaca daily-bar history backfill, and log rotation. The backfill reads market data with the Dashboard account credentials and does not place orders. Strategy jobs can submit orders to their configured paper accounts. Optional LLM jobs remain disabled by default. ThetaData is optional and can be enabled from the Research page with a current subscription.

After changing .env, code, or timer definitions, regenerate agents with ./scripts/setup.sh if the interpreter or checkout path changed, then reload the affected agent:

    launchctl bootout gui/$(id -u)/com.openstock.algo.scheduler
    launchctl bootstrap gui/$(id -u) "$HOME/Library/LaunchAgents/com.openstock.algo.scheduler.plist"

## Status, stop, logs

    launchctl print gui/$(id -u)/com.openstock.algo.equity
    launchctl print gui/$(id -u)/com.openstock.algo.options
    launchctl print gui/$(id -u)/com.openstock.algo.scheduler
    tail -f algo-trader/data/algo/logs/equity.log algo-trader/data/algo/logs/options.log algo-trader/data/algo/logs/launchd-scheduler.log algo-trader/data/algo/logs/alpaca-equity-history-backfill.log

Stop an individual agent with launchctl bootout gui/$(id -u)/com.openstock.algo.NAME. Stop all three (equity, options, scheduler) to disable the Algo Trader. Scheduled job logs are in data/algo/logs/; one-shot jobs do not run concurrently with another instance of themselves.

## Platform limits

This is a per-user setup, not a 24/7 server guarantee. The user must be logged in, network access must be available, and laptop sleep suspends execution. Wake does not replay missed timer slots. The new installer and generated plist structure are covered by tests, but verify the jobs and broker connectivity on the target Mac before relying on unattended operation.
