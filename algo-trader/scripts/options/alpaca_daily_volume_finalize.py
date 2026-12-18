#!/usr/bin/env python3
"""Top up Alpaca option volume from finalized daily bars after the close."""

from __future__ import annotations

import argparse
from datetime import date, datetime, time, timedelta
from decimal import Decimal, InvalidOperation
import fcntl
import json
import os
from pathlib import Path
import time as sleep_time
from typing import Any
from zoneinfo import ZoneInfo

import requests

from broker.options import OptionsPaperClient
from options.research.history_store import OptionsHistoryStore
from options.research.archive import RESEARCH_ROOT


ET = ZoneInfo("America/New_York")
MAX_SYMBOLS_PER_REQUEST = 100
MAX_RECOVERY_AGE_DAYS = 7
MAX_ATTEMPTS = 6
LOCK_PATH = RESEARCH_ROOT / ".alpaca-volume-finalize.lock"
ALGO_ROOT = Path(__file__).resolve().parents[2]
DEFAULT_LOG = Path("data/algo/logs/alpaca-options-volume-finalize.log")


def _as_int(value: Any) -> int | None:
    if value is None or isinstance(value, bool):
        return None
    try:
        number = Decimal(str(value))
    except (InvalidOperation, TypeError, ValueError):
        return None
    if not number.is_finite() or number < 0 or number != number.to_integral_value():
        return None
    return int(number)


def _bar_session_date(value: Any) -> date:
    raw = str(value or "").replace("Z", "+00:00")
    stamp = datetime.fromisoformat(raw)
    if stamp.tzinfo is None or stamp.utcoffset() is None:
        raise ValueError("Alpaca option bar timestamp must include a timezone")
    return stamp.astimezone(ET).date()


def _retry_option_bars(client: OptionsPaperClient, symbols: list[str], session: date) -> dict[str, list[dict]]:
    for attempt in range(MAX_ATTEMPTS):
        try:
            return client.option_daily_bars(symbols, start=session, end=session)
        except requests.RequestException as error:
            response = getattr(error, "response", None)
            status = getattr(response, "status_code", None)
            if attempt == MAX_ATTEMPTS - 1 or (status is not None and status < 500 and status != 429):
                raise
            retry_after = getattr(response, "headers", {}).get("Retry-After") if response is not None else None
            try:
                delay = min(30.0, max(1.0, float(retry_after))) if retry_after else min(30.0, 2.0 ** attempt)
            except (TypeError, ValueError):
                delay = min(30.0, 2.0 ** attempt)
            sleep_time.sleep(delay)
    raise AssertionError("unreachable")


def _finalized_volumes(
    client: OptionsPaperClient, symbols: list[str], session: date,
) -> tuple[dict[str, int], int]:
    """Return one final volume per captured contract; a missing completed bar means zero trades."""
    if not symbols:
        raise ValueError("cannot finalize an empty captured contract set")
    volumes: dict[str, int] = {}
    bars_found = 0
    for offset in range(0, len(symbols), MAX_SYMBOLS_PER_REQUEST):
        batch = symbols[offset:offset + MAX_SYMBOLS_PER_REQUEST]
        response = _retry_option_bars(client, batch, session)
        requested = {symbol.upper() for symbol in batch}
        for raw_symbol, rows in response.items():
            symbol = str(raw_symbol).strip().upper()
            if symbol not in requested or not isinstance(rows, list):
                raise ValueError("Alpaca option bars returned an unexpected contract")
            if any(_bar_session_date(row.get("t")) != session for row in rows):
                raise ValueError(f"Alpaca returned an unexpected daily-bar date for {symbol}")
            if len(rows) > 1:
                raise ValueError(f"Alpaca returned duplicate daily bars for {symbol} on {session}")
            if rows:
                volume = _as_int(rows[0].get("v"))
                if volume is None:
                    raise ValueError(f"Alpaca daily bar omitted a valid volume for {symbol} on {session}")
                volumes[symbol] = volume
                bars_found += 1
        for symbol in requested:
            volumes.setdefault(symbol, 0)
    if bars_found == 0:
        raise RuntimeError("Alpaca returned no option daily bars for this captured chain; refusing to mark it finalized")
    return volumes, bars_found


def _finalize_snapshot(client: OptionsPaperClient, store: OptionsHistoryStore, target: dict) -> dict:
    symbols = store.option_contracts_for_snapshot(int(target["snapshot_id"]))
    if not symbols:
        raise ValueError(f"{target['underlying']} {target['session_date']} has no captured contracts")
    session = date.fromisoformat(str(target["session_date"]))
    volumes, bars_found = _finalized_volumes(client, symbols, session)
    return store.finalize_alpaca_option_volumes(
        snapshot_id=int(target["snapshot_id"]),
        source_row_sha256=str(target["row_sha256"]),
        volumes=volumes, bars_found=bars_found,
    )


def _say(message: str, log_file: Path | None = None) -> None:
    print(message, flush=True)
    if log_file is not None:
        log_file.parent.mkdir(parents=True, exist_ok=True)
        with log_file.open("a", encoding="utf-8") as handle:
            handle.write(f"{datetime.now(ET).isoformat(timespec='seconds')} {message}\n")


def run(
    *, client: OptionsPaperClient | None = None,
    store: OptionsHistoryStore | None = None,
    session_date: date | None = None,
    now: datetime | None = None,
    log_file: Path | None = None,
) -> dict:
    """Finalize the oldest pending captured session in a short recovery window.

    Processing one session per invocation bounds runtime. Successful ticker writes
    are checkpointed in SQLite, so later hourly invocations resume only failures.
    """
    now = now or datetime.now(ET)
    if now.tzinfo is None or now.utcoffset() is None:
        raise ValueError("volume finalizer time must be timezone-aware")
    if session_date is None:
        local_now = now.astimezone(ET)
        end_date = local_now.date() if local_now.time() >= time(16, 5) else local_now.date() - timedelta(days=1)
        start_date = end_date - timedelta(days=MAX_RECOVERY_AGE_DAYS)
    else:
        start_date = end_date = session_date
    store = store or OptionsHistoryStore()
    pending = store.pending_alpaca_volume_snapshots(
        start_date=start_date.isoformat(), end_date=end_date.isoformat(),
    )
    if not pending:
        result = {"status": "no_pending", "start_date": start_date.isoformat(), "end_date": end_date.isoformat()}
        _say(f"Alpaca volume finalization: no pending snapshots through {end_date}.", log_file)
        return result

    target_session = str(pending[0]["session_date"])
    targets = [row for row in pending if str(row["session_date"]) == target_session]
    client = client or OptionsPaperClient()
    completed, errors, contract_count, bars_found, zero_filled = 0, [], 0, 0, 0
    for target in targets:
        try:
            result = _finalize_snapshot(client, store, target)
            completed += 1
            contract_count += int(result["contract_count"])
            bars_found += int(result["bars_found"])
            zero_filled += int(result["zero_filled"])
            _say(
                f"Alpaca option volume finalized {result['underlying']} {target_session}: "
                f"contracts={result['contract_count']} bars={result['bars_found']} "
                f"verified_zero={result['zero_filled']} coverage={result['option_volume_coverage']}.",
                log_file,
            )
        except Exception as error:
            message = f"{type(error).__name__}: {str(error)[:240]}"
            errors.append({"underlying": str(target["underlying"]), "error": message})
            _say(f"Alpaca option volume finalize failed {target['underlying']} {target_session}: {message}", log_file)

    result = {
        "status": "partial" if errors else "complete",
        "session_date": target_session, "snapshots_total": len(targets),
        "snapshots_finalized": completed, "contracts": contract_count,
        "bars_found": bars_found, "verified_zero": zero_filled, "errors": errors,
    }
    _say(
        f"Alpaca option volume finalization {result['status']} for {target_session}: "
        f"{completed}/{len(targets)} snapshots; contracts={contract_count}, "
        f"bars={bars_found}, verified_zero={zero_filled}, errors={len(errors)}.",
        log_file,
    )
    return result


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Finalize Alpaca option volume after the regular market close")
    parser.add_argument("--session-date", type=date.fromisoformat, help="one explicit captured session to finalize")
    parser.add_argument("--log-file", type=Path, default=DEFAULT_LOG)
    args = parser.parse_args(argv)
    log_file = args.log_file if args.log_file.is_absolute() else ALGO_ROOT / args.log_file
    LOCK_PATH.parent.mkdir(parents=True, exist_ok=True)
    with LOCK_PATH.open("a+") as lock:
        try:
            fcntl.flock(lock.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            _say("Alpaca option volume finalizer is already running; this invocation skipped.", log_file)
            return 0
        try:
            result = run(session_date=args.session_date, log_file=log_file)
        except Exception as error:
            _say(f"Alpaca option volume finalizer stopped: {type(error).__name__}: {str(error)[:240]}", log_file)
            return 1
    return 1 if result["status"] == "partial" else 0


if __name__ == "__main__":
    raise SystemExit(main())
