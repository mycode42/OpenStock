"""Launchd timer runner; reads systemd templates and evaluates in New York time.

launchd calendar intervals use the host's local time zone, unlike the existing
systemd units which explicitly use America/New_York. This single per-user
agent therefore evaluates those existing OnCalendar expressions with zoneinfo.
It deliberately skips missed slots after sleep/shutdown instead of submitting
late orders when a Mac wakes.
"""

from __future__ import annotations

import argparse
import fcntl
import json
import os
import shlex
import signal
import subprocess
import sys
import time
from dataclasses import dataclass
from datetime import datetime
from pathlib import Path
from zoneinfo import ZoneInfo

from dotenv import dotenv_values, load_dotenv

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from runtime.credentials import missing_credentials  # noqa: E402

WEEKDAYS = {"Mon": 0, "Tue": 1, "Wed": 2, "Thu": 3, "Fri": 4, "Sat": 5, "Sun": 6}
ET = ZoneInfo("America/New_York")
OPTIONAL_LLM = {"equity-research", "llm-driven", "llm-digest"}
STARTUP_JOBS = {"alpaca-equity-history-backfill", "smart", "theta-pipeline"}


@dataclass(frozen=True)
class CalendarRule:
    weekdays: frozenset[int] | None
    hours: frozenset[int] | None
    minutes: frozenset[int] | None

    def matches(self, when: datetime) -> bool:
        return (self.weekdays is None or when.weekday() in self.weekdays) and (self.hours is None or when.hour in self.hours) and (self.minutes is None or when.minute in self.minutes)


def _values(spec: str, low: int, high: int) -> frozenset[int] | None:
    if spec == "*":
        return None
    if ".." in spec:
        bounds = spec.split("..")
        if len(bounds) == 2 and all(part.isdigit() for part in bounds):
            start, end = map(int, bounds)
            if low <= start <= end <= high:
                return frozenset(range(start, end + 1))
    if "/" in spec:
        values = spec.split("/")
        if len(values) == 2 and all(part.isdigit() for part in values):
            start, step = map(int, values)
            if low <= start <= high and step > 0:
                return frozenset(range(start, high + 1, step))
    if spec.isdigit():
        value = int(spec)
        if low <= value <= high:
            return frozenset({value})
    raise ValueError(f"unsupported calendar field: {spec}")


def parse_oncalendar(value: str) -> CalendarRule:
    """Parse only the explicit, recurring OnCalendar subset used by our units."""
    parts = value.split()
    weekdays = None
    if parts and ".." in parts[0] and parts[0].split("..")[0] in WEEKDAYS:
        start, end = parts.pop(0).split("..")
        if end not in WEEKDAYS or WEEKDAYS[start] > WEEKDAYS[end]:
            raise ValueError(f"unsupported weekday range: {value}")
        weekdays = frozenset(range(WEEKDAYS[start], WEEKDAYS[end] + 1))
    if len(parts) != 2 or parts[0] != "*-*-*":
        raise ValueError(f"unsupported calendar date: {value}")
    clock = parts[1]
    fields = clock.split(":")
    if len(fields) != 3 or fields[2] != "00":
        raise ValueError(f"unsupported calendar time: {value}")
    return CalendarRule(weekdays, _values(fields[0], 0, 23), _values(fields[1], 0, 59))


def read_sections(path: Path) -> dict[str, list[str]]:
    sections: dict[str, list[str]] = {}
    section = ""
    for raw in path.read_text(encoding="utf-8").splitlines():
        line = raw.strip()
        if not line or line.startswith("#"):
            continue
        if line.startswith("[") and line.endswith("]"):
            section = line[1:-1]
            sections.setdefault(section, [])
        elif "=" in line:
            sections.setdefault(section, []).append(line)
    return sections


def parse_timers(root: Path) -> list[dict]:
    templates = root / "ops" / "systemd"
    timers = []
    for timer_path in sorted(templates.glob("*.timer")):
        timer = read_sections(timer_path)
        service_name = next((line.split("=", 1)[1] for line in timer.get("Timer", []) if line.startswith("Unit=")), timer_path.stem + ".service")
        service_path = templates / service_name
        if not service_path.is_file():
            raise ValueError(f"timer {timer_path.name} references missing {service_name}")
        calendar_lines = [line.split("=", 1)[1] for line in timer.get("Timer", []) if line.startswith("OnCalendar=")]
        if any(not value.endswith(" America/New_York") for value in calendar_lines):
            raise ValueError(f"timer {timer_path.name} must specify America/New_York on every schedule")
        rules = [parse_oncalendar(value.removesuffix(" America/New_York")) for value in calendar_lines]
        if not rules:
            raise ValueError(f"timer {timer_path.name} has no OnCalendar")
        service = read_sections(service_path)
        commands = [line.split("=", 1)[1] for line in service.get("Service", []) if line.startswith("ExecStart=")]
        if not commands:
            raise ValueError(f"service {service_name} has no ExecStart")
        timers.append({"name": timer_path.stem, "service": service_name, "rules": rules, "commands": commands, "service_sections": service})
    return timers


def _enabled(name: str, env: dict[str, str]) -> bool:
    if name in OPTIONAL_LLM:
        return env.get("OPENSTOCK_ENABLE_LLM_TIMERS", "").strip() == "1"
    if name == "theta-pipeline":
        return env.get("OPENSTOCK_ENABLE_THETA_TIMER", "").strip() == "1"
    return True


def _command_argv(command: str, root: Path, python: str) -> list[str]:
    # Split the template before substituting filesystem paths. Windows checkout
    # paths commonly contain spaces and backslashes, neither of which should
    # be reparsed as part of a command string.
    argv = shlex.split(command)
    argv = [
        token.replace("{ROOT}", str(root))
        .replace("{PYTHON}", python)
        .replace("{ENV_FILE}", str(root.parent / ".env"))
        for token in argv
    ]
    if not argv or argv[0] != python:
        raise ValueError(f"unsupported ExecStart (expected configured Python): {command}")
    return argv[1:]


def _log_paths(job: dict, root: Path) -> tuple[Path, Path, str]:
    section = job["service_sections"].get("Service", [])
    stdout_spec = next((line.split("=", 1)[1] for line in section if line.startswith("StandardOutput=")), "journal")
    stderr_spec = next((line.split("=", 1)[1] for line in section if line.startswith("StandardError=")), stdout_spec)

    def path_for(spec: str) -> Path | None:
        if spec == "journal":
            return None
        kind, sep, value = spec.partition(":")
        if not sep or kind not in {"append", "truncate"}:
            raise ValueError(f"unsupported service output setting: {spec}")
        return Path(value.replace("{ROOT}", str(root)))

    out_path, err_path = path_for(stdout_spec), path_for(stderr_spec)
    fallback = root / "data" / "algo" / "logs" / f"{job['name']}.log"
    out_path = out_path or fallback
    err_path = err_path or out_path
    mode = "w" if stdout_spec.startswith("truncate:") else "a"
    return out_path, err_path, mode


def due_jobs(jobs: list[dict], now: datetime, env: dict[str, str] | None = None) -> list[dict]:
    env = env or {}
    return [
        job for job in jobs
        if _enabled(job["name"], env)
        and not missing_credentials(job["name"], env)
        and any(rule.matches(now) for rule in job["rules"])
    ]


def ready_jobs(
    jobs: list[dict], now: datetime, env: dict[str, str], startup_pending: set[str],
) -> list[dict]:
    return [
        job for job in jobs
        if (
            job["name"] in startup_pending
            or any(rule.matches(now) for rule in job["rules"])
        )
        and _enabled(job["name"], env)
        and not missing_credentials(job["name"], env)
    ]


def run(root: Path, env_file: Path) -> int:
    root, env_file = root.resolve(), env_file.resolve()
    data_dir = root / "data" / "algo"
    data_dir.mkdir(parents=True, exist_ok=True)
    lock = (data_dir / "launchd-scheduler.lock").open("a+")
    os.chmod(lock.name, 0o600)
    try:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        print("another Algo Trader launchd scheduler holds the lock", flush=True)
        return 0
    original_env_keys = set(os.environ)
    load_dotenv(env_file, override=False)
    jobs = parse_timers(root)
    python = sys.executable
    env = dict(os.environ)
    state_path = data_dir / "launchd-scheduler-state.json"
    try:
        state = json.loads(state_path.read_text(encoding="utf-8")) if state_path.exists() else {"slots": {}}
    except (OSError, json.JSONDecodeError):
        state = {"slots": {}}
    slots = state.setdefault("slots", {})
    processes: dict[str, subprocess.Popen] = {}
    startup_pending = set(STARTUP_JOBS)
    reloadable_keys = {
        "ALPACA_EQUITY_API_KEY", "ALPACA_EQUITY_API_SECRET", "ALPACA_EQUITY_ACCOUNT_ID",
        "ALPACA_SMART_API_KEY", "ALPACA_SMART_API_SECRET", "ALPACA_SMART_ACCOUNT_ID",
        "ALPACA_MOMENTUM_API_KEY", "ALPACA_MOMENTUM_API_SECRET", "ALPACA_MOMENTUM_ACCOUNT_ID",
        "ALPACA_MANUAL_API_KEY", "ALPACA_MANUAL_API_SECRET",
        "THETA_DATA_API_KEY", "THETADATA_API_KEY", "OPENSTOCK_ENABLE_THETA_TIMER",
    }
    managed_file_values = {
        name: str(value or "")
        for name, value in dotenv_values(env_file).items()
        if name in reloadable_keys and name not in original_env_keys
    }
    stopping = False

    def stop(_signum, _frame):
        nonlocal stopping
        stopping = True
        for process in processes.values():
            if process.poll() is None:
                process.terminate()

    signal.signal(signal.SIGTERM, stop)
    signal.signal(signal.SIGINT, stop)

    while not stopping:
        # Credentials can be added from OpenStock while this scheduler is
        # already running. Refresh only these keys, preserving explicit
        # LaunchAgent environment overrides.
        file_values = dotenv_values(env_file)
        for name in reloadable_keys:
            if name in original_env_keys:
                continue
            if name in file_values:
                value = str(file_values[name] or "")
                os.environ[name] = value
                managed_file_values[name] = value
            elif name in managed_file_values:
                if os.environ.get(name) == managed_file_values[name]:
                    os.environ.pop(name, None)
                managed_file_values.pop(name, None)
        env = dict(os.environ)
        now = datetime.now(ET)
        for name, process in list(processes.items()):
            if process.poll() is not None:
                del processes[name]
        slot = now.strftime("%Y-%m-%dT%H:%M")
        eligible = ready_jobs(jobs, now, env, startup_pending)
        for job in eligible:
            name = job["name"]
            if slots.get(name) == slot or name in processes:
                continue
            # Persist before spawning: after a crash/restart prefer a skipped
            # order slot over a duplicate submission.
            slots[name] = slot
            slots = {key: value for key, value in slots.items() if value >= now.strftime("%Y-%m-%dT%H:%M")}
            state["slots"] = slots
            temp_path = state_path.with_suffix(".tmp")
            temp_path.write_text(json.dumps(state, sort_keys=True), encoding="utf-8")
            temp_path.chmod(0o600)
            temp_path.replace(state_path)
            argv_commands = [_command_argv(command, root, python) for command in job["commands"]]
            stdout_path, stderr_path, mode = _log_paths(job, root)
            stdout_path.parent.mkdir(parents=True, exist_ok=True)
            stderr_path.parent.mkdir(parents=True, exist_ok=True)
            out_handle = stdout_path.open(mode, encoding="utf-8")
            err_handle = out_handle if stderr_path == stdout_path else stderr_path.open("a", encoding="utf-8")
            args = [python, str(root / "scripts" / "launchd_exec.py"), "--env-file", str(env_file), "--commands-json", json.dumps(argv_commands, separators=(",", ":"))]
            try:
                processes[name] = subprocess.Popen(args, cwd=root, env=env, stdout=out_handle, stderr=err_handle, start_new_session=True)
                startup_pending.discard(name)
                print(f"started {name} at {slot} ET", flush=True)
            except OSError as exc:
                print(f"could not start {name}: {exc}", flush=True)
            finally:
                out_handle.close()
                if err_handle is not out_handle:
                    err_handle.close()
        time.sleep(5)
    for process in processes.values():
        try:
            process.wait(timeout=20)
        except subprocess.TimeoutExpired:
            process.kill()
    return 0


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--root", required=True, type=Path)
    parser.add_argument("--env-file", required=True, type=Path)
    args = parser.parse_args()
    return run(args.root, args.env_file)


if __name__ == "__main__":
    raise SystemExit(main())
