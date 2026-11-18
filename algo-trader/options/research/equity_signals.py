"""Equity signals as the live book acted on them, kept in the options history database.

The directional overlay trades on portfolio.last_signals from a fresh, healthy equity scan, and only while
entries are not paused (options/paper.py). Every save of the equity state writes that same snapshot here,
keyed by scan time, so research reads the signals the book actually had at each moment, with the same gates.
"""

from __future__ import annotations

import json
import sqlite3
from datetime import datetime, timezone
from pathlib import Path

from options.research.history_store import DEFAULT_DATABASE

# The live overlay's freshness limit (options/config.default.json: max_signal_age_seconds).
MAX_SIGNAL_AGE_SECONDS = 900

SCHEMA = """
CREATE TABLE IF NOT EXISTS equity_scan (
    scan_epoch REAL PRIMARY KEY,
    scan_at TEXT NOT NULL,
    scan_status TEXT,
    entries_paused INTEGER NOT NULL,
    signals_json TEXT NOT NULL,
    recorded_at TEXT NOT NULL
)
"""


def _connect(database: Path | None) -> sqlite3.Connection:
    connection = sqlite3.connect(str(database or DEFAULT_DATABASE), timeout=60.0)
    connection.execute(SCHEMA)
    return connection


def record_scan(portfolio: dict, *, database: Path | None = None) -> bool:
    """Store the equity scan in the portfolio state. Re-saving the same scan replaces its row, so the final status wins."""
    raw_scan_at = portfolio.get("last_scan_at")
    if not raw_scan_at:
        return False
    scan_at = datetime.fromisoformat(str(raw_scan_at).replace("Z", "+00:00"))
    if scan_at.tzinfo is None or scan_at.utcoffset() is None:
        raise ValueError("equity scan time must be timezone-aware")
    signals = portfolio.get("last_signals")
    if not isinstance(signals, list):
        signals = []
    connection = _connect(database)
    try:
        with connection:
            connection.execute(
                "INSERT OR REPLACE INTO equity_scan (scan_epoch, scan_at, scan_status, entries_paused, signals_json, recorded_at)"
                " VALUES (?, ?, ?, ?, ?, ?)",
                (
                    scan_at.timestamp(), scan_at.astimezone(timezone.utc).isoformat(),
                    portfolio.get("last_scan_status"), 1 if portfolio.get("entries_paused") else 0,
                    json.dumps(signals, sort_keys=True, default=str),
                    datetime.now(timezone.utc).isoformat(),
                ),
            )
    finally:
        connection.close()
    return True


def signals_at(as_of: datetime, *, database: Path | None = None,
               max_age_seconds: int = MAX_SIGNAL_AGE_SECONDS) -> list[dict]:
    """The equity signals the live overlay would have traded on at `as_of`, or [] if it would have had none."""
    if as_of.tzinfo is None or as_of.utcoffset() is None:
        raise ValueError("as_of must be timezone-aware")
    connection = _connect(database)
    try:
        row = connection.execute(
            "SELECT scan_epoch, scan_at, scan_status, entries_paused, signals_json FROM equity_scan"
            " WHERE scan_epoch <= ? ORDER BY scan_epoch DESC LIMIT 1",
            (as_of.timestamp(),),
        ).fetchone()
    finally:
        connection.close()
    if row is None:
        return []
    epoch, scan_at, status, paused, signals_json = row
    if as_of.timestamp() - epoch > max_age_seconds or status != "ok" or paused:
        return []
    output = []
    for item in json.loads(signals_json):
        if isinstance(item, dict):
            output.append({**item, "known_at": scan_at})
    return output
