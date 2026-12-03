"""Keep a long-running Algo Trader service idle until its paper credentials exist."""

from __future__ import annotations

import argparse
import signal
import subprocess
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from runtime.credentials import missing_credentials  # noqa: E402


def run(service: str, command: list[str], *, interval_seconds: int = 30) -> int:
    if not command:
        raise ValueError("a command is required after --")
    if interval_seconds < 1:
        raise ValueError("interval must be positive")

    stopping = False
    child: subprocess.Popen | None = None

    def stop(signum, _frame):
        nonlocal stopping
        stopping = True
        if child is not None and child.poll() is None:
            child.send_signal(signum)

    previous_term = signal.signal(signal.SIGTERM, stop)
    previous_int = signal.signal(signal.SIGINT, stop)
    try:
        announced = False
        while not stopping:
            missing = missing_credentials(service)
            if not missing:
                break
            if not announced:
                print(f"OpenStock {service}: idle; waiting for credentials ({', '.join(missing)})", flush=True)
                announced = True
            time.sleep(interval_seconds)
        if stopping:
            return 0
        print(f"OpenStock {service}: credentials configured; starting paper service", flush=True)
        child = subprocess.Popen(command)
        return child.wait()
    finally:
        signal.signal(signal.SIGTERM, previous_term)
        signal.signal(signal.SIGINT, previous_int)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--service", required=True)
    parser.add_argument("--interval-seconds", type=int, default=30)
    parser.add_argument("command", nargs=argparse.REMAINDER)
    args = parser.parse_args(argv)
    command = args.command[1:] if args.command[:1] == ["--"] else args.command
    return run(args.service, command, interval_seconds=args.interval_seconds)


if __name__ == "__main__":
    raise SystemExit(main())
