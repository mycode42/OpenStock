"""Run one or more unit commands with the root OpenStock .env loaded."""

from __future__ import annotations

import argparse
import json
import os
import subprocess
import sys
import signal
import time
from pathlib import Path

from dotenv import load_dotenv


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--env-file", required=True, type=Path)
    parser.add_argument("--commands-json", required=True)
    args = parser.parse_args()
    commands = json.loads(args.commands_json)
    if not isinstance(commands, list) or not commands or any(
        not isinstance(command, list) or not command or any(not isinstance(arg, str) for arg in command)
        for command in commands
    ):
        parser.error("commands-json must be a non-empty list of argv arrays")
    load_dotenv(args.env_file, override=False)
    for command in commands:
        child = subprocess.Popen(command, start_new_session=True)
        stopping = False
        stop_at = 0.0

        def stop(signum, _frame):
            nonlocal stopping
            nonlocal stop_at
            stopping = True
            stop_at = time.monotonic()
            if child.poll() is None:
                try:
                    os.killpg(child.pid, signum)
                except ProcessLookupError:
                    pass

        previous_term = signal.signal(signal.SIGTERM, stop)
        previous_int = signal.signal(signal.SIGINT, stop)
        try:
            while child.poll() is None:
                if stopping and time.monotonic() - stop_at > 10:
                    try:
                        os.killpg(child.pid, signal.SIGKILL)
                    except ProcessLookupError:
                        pass
                time.sleep(0.25)
            result_code = child.wait()
        finally:
            signal.signal(signal.SIGTERM, previous_term)
            signal.signal(signal.SIGINT, previous_int)
        if result_code:
            return result_code
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
