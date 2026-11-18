"""Intraday and close equity snapshots for the Alpaca options paper account.

Records use the same shape as the Algo account snapshots in reporting/performance.py and
are stored in the same table, keyed by the options account ID.
"""

from __future__ import annotations

from contextlib import closing
from datetime import datetime, timedelta
from pathlib import Path

from market.sessions import ET
from options import sleeve_ledger
from options.config import load_options_config
from reporting import snapshot_store


INTRADAY_INTERVAL = timedelta(minutes=5)
TRADING_MODE = "options"


def previous_close_equity(account_id: str) -> float | None:
    """The sleeve's last recorded close, for its daily P&L."""
    closes = [row for row in snapshot_store.load(TRADING_MODE, account_id, kind="close") if float(row.get("equity") or 0) > 0]
    return float(closes[-1]["equity"]) if closes else None


def build_snapshot(kind: str, now: datetime, sleeve: dict, position_count: int, account_id: str, *, previous_equity: float | None) -> dict:
    """One options sleeve point in the shared account: its own equity, exposure, and P&L."""
    local = now.astimezone(ET)
    equity = float(sleeve["equity"])
    invested = sum(abs(float(row.get("market_value") or 0)) for row in sleeve["option_rows"])
    invested += abs(float(sleeve["owned_share_market_value"]))
    daily_pnl = equity - previous_equity if previous_equity and previous_equity > 0 else None
    return {
        "date": local.strftime("%Y-%m-%d"),
        "timestamp": local.isoformat(),
        "snapshot_kind": kind,
        "trading_mode": TRADING_MODE,
        "account_id": account_id,
        "equity": equity,
        "cash": equity - invested,
        "invested": invested,
        "position_count": position_count,
        "daily_pnl": daily_pnl,
        "daily_pnl_pct": round(daily_pnl / previous_equity * 100, 4) if daily_pnl is not None else None,
    }


def write_snapshot(database: Path | None, account_id: str, snapshot: dict) -> None:
    """Store one options snapshot under the options account ID."""
    with closing(snapshot_store.connect(database)) as connection:
        if snapshot["snapshot_kind"] == "intraday":
            snapshot_store.insert(connection, snapshot, trading_mode=TRADING_MODE, account_id=account_id)
        else:
            snapshot_store.store_close(connection, snapshot, trading_mode=TRADING_MODE, account_id=account_id)


class OptionsSnapshotSchedule:
    """Decides which snapshot is due on each poll of the options daemon.

    Intraday points come every five minutes, around the clock. The close is taken once
    per trading day, on the first poll after the regular close.
    """

    def __init__(self, client, database: Path | None = None, *, share: float | None = None):
        self.client = client
        self.database = database
        self.share = share
        self.last_intraday: datetime | None = None
        self.close_day: str | None = None

    def tick(self, now: datetime, window) -> str | None:
        """Capture what is due on this poll and return its kind, if any."""
        captured = None
        if self.last_intraday is None or now - self.last_intraday >= INTRADAY_INTERVAL:
            self.last_intraday = now
            self._capture("intraday", now)
            captured = "intraday"
        if window is not None and now >= window.regular_close and self.close_day != window.trade_date:
            with closing(snapshot_store.connect(self.database)) as connection:
                recorded = snapshot_store.recorded_close(
                    connection, trading_mode=TRADING_MODE, account_id=self.client.account_id, market_day=window.trade_date,
                )
            if recorded is not None:
                self.close_day = window.trade_date
            else:
                # Recorded only after a successful write, so a failed close is retried on the next poll.
                self._capture("close", now)
                self.close_day = window.trade_date
                captured = "close"
        return captured

    def _capture(self, kind: str, now: datetime) -> None:
        account = self.client.verify_account()
        share = self.share if self.share is not None else float(load_options_config()["sleeve"]["account_share"])
        sleeve = sleeve_ledger.state(
            self.client, account_equity=float(account["equity"]), share=share, now=now,
        )
        position_count = len(sleeve["option_rows"]) + len(sleeve["owned_rows"])
        snapshot = build_snapshot(
            kind, now, sleeve, position_count, self.client.account_id,
            previous_equity=previous_close_equity(self.client.account_id),
        )
        write_snapshot(self.database, self.client.account_id, snapshot)
