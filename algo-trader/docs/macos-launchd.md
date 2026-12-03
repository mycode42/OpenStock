# macOS launchd services

The Algo Trader supports macOS through user LaunchAgents. It does not install privileged system LaunchDaemons. LaunchAgents are active in the logged-in user's GUI session; a Mac that sleeps or is shut down cannot run trading or scheduled jobs. The scheduler intentionally skips timer slots missed during sleep rather than running them late.

## Install and start

From algo-trader/, install dependencies and render the agents:

    ./scripts/setup.sh

This writes com.openstock.algo.equity.plist, com.openstock.algo.options.plist, and com.openstock.algo.scheduler.plist under ~/Library/LaunchAgents. It does not load them, start any service, or create .env. Review the root OpenStock .env first and keep broker endpoints on paper. Then load each agent:

    launchctl bootstrap gui/$(id -u) "$HOME/Library/LaunchAgents/com.openstock.algo.equity.plist"
    launchctl bootstrap gui/$(id -u) "$HOME/Library/LaunchAgents/com.openstock.algo.options.plist"
    launchctl bootstrap gui/$(id -u) "$HOME/Library/LaunchAgents/com.openstock.algo.scheduler.plist"

The equity and options daemons are long-running. Scheduled jobs are dispatched by the scheduler agent from the existing ops/systemd/*.timer and matching service templates. The scheduler uses America/New_York, independent of the Mac's configured time zone. Native launchd calendar intervals use the host-local time zone, which is why the timers are evaluated by this single scheduler rather than translated directly into local-time plist schedules.

## Default and optional jobs

By default, the scheduler includes health checks, Smart and Momentum paper strategy jobs, options history capture, and log rotation. These scheduled strategy jobs can submit orders to their configured paper accounts. The optional equity-research, llm-driven, and llm-digest jobs are disabled by default; enable them by setting OPENSTOCK_ENABLE_LLM_TIMERS=1 in the root .env, then restart the scheduler agent. They may call a paid model provider and research/digest reports can send Telegram messages. ThetaData remains opt-in with OPENSTOCK_ENABLE_THETA_TIMER=1 and requires a current subscription. Do not enable a timer group unless its keys, endpoint, account, and cost implications are understood.

After changing .env, code, or timer definitions, regenerate agents with ./scripts/setup.sh if the interpreter or checkout path changed, then reload the affected agent:

    launchctl bootout gui/$(id -u)/com.openstock.algo.scheduler
    launchctl bootstrap gui/$(id -u) "$HOME/Library/LaunchAgents/com.openstock.algo.scheduler.plist"

## Status, stop, logs

    launchctl print gui/$(id -u)/com.openstock.algo.equity
    launchctl print gui/$(id -u)/com.openstock.algo.options
    launchctl print gui/$(id -u)/com.openstock.algo.scheduler
    tail -f data/algo/logs/equity.log data/algo/logs/options.log data/algo/logs/launchd-scheduler.log

Stop an individual agent with launchctl bootout gui/$(id -u)/com.openstock.algo.NAME. Stop all three (equity, options, scheduler) to disable the Algo Trader. Scheduled job logs are in data/algo/logs/; one-shot jobs do not run concurrently with another instance of themselves.

## Platform limits

This is a per-user setup, not a 24/7 server guarantee. The user must be logged in, network access must be available, and laptop sleep suspends execution. Wake does not replay missed timer slots. The new installer and generated plist structure are covered by tests, but verify the jobs and broker connectivity on the target Mac before relying on unattended operation.
