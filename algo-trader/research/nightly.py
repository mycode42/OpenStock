"""``python -m research.nightly``: equity and options research, run in parallel as two processes.

The live system runs its equity and options sides as separate processes at the same time. The nightly job
does the same: both research commands start together, and the job exits non-zero if either one fails.
Equity output goes to the unit log; options writes its own log through research.options.
"""

from __future__ import annotations

import subprocess
import sys
from typing import Callable, Sequence

EQUITY_COMMAND = [sys.executable, "-m", "research.equity"]
OPTIONS_COMMAND = [sys.executable, "-m", "research.options"]


def run_in_parallel(commands: Sequence[tuple[str, list[str], dict]]) -> dict[str, int]:
    """Start every command at once, wait for all of them, and return each exit code by name."""
    started = []
    for name, command, options in commands:
        started.append((name, subprocess.Popen(command, **options)))
    return {name: process.wait() for name, process in started}


def main(argv: list[str] | None = None, *, runner: Callable = run_in_parallel) -> int:
    results = runner([
        ("equity", EQUITY_COMMAND, {}),
        # research.options writes its own log file, so its console copy is discarded to keep the unit log readable.
        ("options", OPTIONS_COMMAND, {"stdout": subprocess.DEVNULL}),
    ])
    failed = {name: code for name, code in results.items() if code != 0}
    if failed:
        print(f"nightly research failed: {failed}", file=sys.stderr, flush=True)
        return max(failed.values()) or 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
