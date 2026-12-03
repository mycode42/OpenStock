"""Render per-user macOS LaunchAgents for the Algo Trader.

The installer only writes plist files. It never bootstraps or starts a job.
Schedules are read from the existing systemd timer/service templates by the
single scheduler agent, keeping Linux and macOS job definitions aligned.
"""

from __future__ import annotations

import argparse
import json
import plistlib
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
AGENTS = {
    "equity": ["-m", "portfolio.daemon", "--mode", "algo"],
    "options": ["-m", "options.daemon", "--submit", "--interval-seconds", "900", "--opening-delay-minutes", "10", "--entry-cutoff-minutes", "15"],
}


def launch_agents_dir() -> Path:
    return Path.home() / "Library" / "LaunchAgents"


def _plist(label: str, arguments: list[str], root: Path, log: Path, *, keep_alive: bool) -> dict:
    return {
        "Label": label,
        "ProgramArguments": arguments,
        "WorkingDirectory": str(root),
        "RunAtLoad": True,
        "KeepAlive": keep_alive,
        "ProcessType": "Background",
        "EnvironmentVariables": {
            "HOME": str(Path.home()),
            "PATH": "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin",
            "PYTHONUNBUFFERED": "1",
        },
        "StandardOutPath": str(log),
        "StandardErrorPath": str(log),
        "Umask": 63,
    }


def install(target: Path | None = None, root: Path | None = None, python: str | None = None) -> list[Path]:
    """Write equity, options, and timer-scheduler LaunchAgents."""
    root = (root or ROOT).resolve()
    target = target or launch_agents_dir()
    python = str(Path(python or sys.executable).resolve())
    env_file = root.parent / ".env"
    log_dir = root / "data" / "algo" / "logs"
    target.mkdir(parents=True, exist_ok=True)
    log_dir.mkdir(parents=True, exist_ok=True)
    for log_name in ("equity.log", "options.log", "launchd-scheduler.log"):
        log_path = log_dir / log_name
        log_path.touch(mode=0o600, exist_ok=True)
        log_path.chmod(0o600)
    agents: dict[str, dict] = {}
    for name, command in AGENTS.items():
        guarded = [python, str(root / "scripts" / "wait_for_credentials.py"), "--service", name, "--", python, *command]
        args = [python, str(root / "scripts" / "launchd_exec.py"), "--env-file", str(env_file), "--commands-json", json.dumps([guarded], separators=(",", ":"))]
        agents[name] = _plist(f"com.openstock.algo.{name}", args, root, log_dir / f"{name}.log", keep_alive=True)
    scheduler_args = [python, str(root / "scripts" / "launchd_scheduler.py"), "--root", str(root), "--env-file", str(env_file)]
    agents["scheduler"] = _plist("com.openstock.algo.scheduler", scheduler_args, root, log_dir / "launchd-scheduler.log", keep_alive=True)

    written = []
    for name, content in agents.items():
        path = target / f"{content['Label']}.plist"
        with path.open("wb") as stream:
            plistlib.dump(content, stream, fmt=plistlib.FMT_XML, sort_keys=True)
        path.chmod(0o600)
        written.append(path)
    return written


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument(
        "--setup-managed", action="store_true",
        help="omit manual bootstrap instructions because setup.sh activates the agents",
    )
    args = parser.parse_args(argv)
    if sys.platform != "darwin":
        print("warning: rendering macOS LaunchAgents on a non-macOS host", file=sys.stderr)
    written = install()
    for path in written:
        print(f"wrote {path}")
    if args.setup_managed:
        print("LaunchAgents prepared; setup will load and start them.")
        return 0
    env_file = ROOT.parent / ".env"
    if not env_file.exists():
        print(f"warning: {env_file} is missing; jobs will not start until it exists", file=sys.stderr)
    print("No jobs were started. After reviewing .env, load the core daemons and scheduler with:")
    for path in written:
        print(f"  launchctl bootstrap gui/$(id -u) '{path}'")
    print("Check: launchctl print gui/$(id -u)/com.openstock.algo.scheduler")
    print("Stop:  launchctl bootout gui/$(id -u)/com.openstock.algo.scheduler")
    print("See docs/macos-launchd.md for optional timers, status, logs, and safety notes.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
