"""systemd ExecCondition helper: skip one-shot work until credentials exist."""

from __future__ import annotations

import argparse
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from runtime.credentials import missing_credentials  # noqa: E402


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--service", required=True)
    args = parser.parse_args(argv)
    missing = missing_credentials(args.service)
    if missing:
        print(f"OpenStock {args.service}: waiting for credentials ({', '.join(missing)})", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
