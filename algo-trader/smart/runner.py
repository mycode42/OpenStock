"""One Smart decision per trading day: score the universe, size the position, place one limit order, record the point.

Run by smart.timer at 15:50 New York time. Without --submit it only plans and prints.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import logging
import math
import sys
from datetime import datetime, timezone
from pathlib import Path
from zoneinfo import ZoneInfo

from smart import config, strategy
from smart.broker import SmartAlpaca, window_start
from runtime.atomic import atomic_write_json
from runtime.paths import DATA_DIR

LOG = logging.getLogger("smart")
ET = ZoneInfo("America/New_York")
STATE_PATH = DATA_DIR / "smart" / "state.json"
TERMINAL = {"filled", "canceled", "expired", "rejected"}


def load_state(path: Path = STATE_PATH) -> dict:
    if not path.exists():
        return {"state": strategy.FLAT, "decisions": []}
    return json.loads(path.read_text(encoding="utf-8"))


def _completed_bars(bars: list[dict], now: datetime) -> list[dict]:
    """Drop today's bar until the session has closed, so the score uses completed sessions only."""
    local = now.astimezone(ET)
    if local.hour * 60 + local.minute >= 16 * 60 + 5:
        return bars
    today = local.date().isoformat()
    return [bar for bar in bars if str(bar.get("t", ""))[:10] != today]


def _client_order_id(symbol: str, delta: int, today: str) -> str:
    side = "buy" if delta > 0 else "sell"
    return "smart-" + hashlib.sha256(f"{today}:{symbol}:{side}:{abs(delta)}".encode()).hexdigest()[:30]


def _order_for(symbol: str, delta: int, bid: float, ask: float, today: str) -> dict:
    side = "buy" if delta > 0 else "sell"
    band = config.ORDER_BAND_BPS / 10_000
    # A buy rests above the ask and a sell below the bid, by the band, so it fills like the exits do.
    limit = math.ceil(ask * (1 + band) * 100) / 100 if side == "buy" else math.floor(bid * (1 - band) * 100) / 100
    return {
        "symbol": symbol,
        "qty": str(abs(delta)),
        "side": side,
        "type": "limit",
        "limit_price": f"{limit:.2f}",
        "time_in_force": "day",
        "client_order_id": _client_order_id(symbol, delta, today),
    }


def run(*, submit: bool, now: datetime | None = None, broker: SmartAlpaca | None = None,
        state_path: Path = STATE_PATH, record_snapshot=None) -> dict:
    now = now or datetime.now(timezone.utc)
    if now.tzinfo is None or now.utcoffset() is None:
        raise ValueError("run time must be timezone-aware")
    client = broker or SmartAlpaca()
    account = client.verify_account()
    symbol = config.UNIVERSE[0]
    today = now.astimezone(ET).date().isoformat()

    bars = _completed_bars(client.bars(symbol, start=window_start(now)), now)
    closes = [float(bar["c"]) for bar in bars]
    volumes = [float(bar["v"]) for bar in bars]
    previous = load_state(state_path)
    decision = strategy.decide(previous.get("state", strategy.FLAT), closes, volumes)
    decision["as_of"] = str(bars[-1]["t"])[:10] if bars else None
    equity = float(account["equity"])
    holdings = sum(float(row.get("qty") or 0) for row in client.positions() if str(row.get("symbol", "")).upper() == symbol)
    result = {"date": today, "symbol": symbol, "decision": decision, "holdings": holdings,
              "equity": equity, "order": None, "submitted": False, "note": None}

    if not closes:
        result["note"] = "no bars returned"
    else:
        price = closes[-1]
        target_value = equity * config.TARGET_WEIGHT if decision["state"] == strategy.LONG else 0.0
        target = math.floor(target_value / price) if price > 0 else 0
        cap = math.floor(config.MAX_ORDER_NOTIONAL_USD / price) if price > 0 else 0
        delta = target - int(holdings)
        delta = max(-cap, min(cap, delta))
        result["target_shares"] = target
        if delta == 0:
            result["note"] = "already at target"
        elif any(str(order.get("symbol", "")).upper() == symbol for order in client.open_orders()):
            result["note"] = "an earlier Smart order is still open"
        elif client.order_by_client_id(_client_order_id(symbol, delta, today)):
            result["note"] = "today's order already exists"
        else:
            bid, ask = client.bid_ask(symbol)
            order = _order_for(symbol, delta, bid, ask, today)
            result["order"] = order
            if submit:
                response = client.submit_order(order)
                result["submitted"] = True
                result["broker_order"] = {"id": response.get("id"), "status": response.get("status")}
            else:
                result["note"] = "dry run: not submitted"

    # Only a submitted day is recorded; a planning run leaves the state as it was.
    if submit:
        atomic_write_json(state_path, {
            "state": decision["state"],
            "as_of": decision["as_of"],
            "composite": decision["composite"],
            "percentiles": decision["percentiles"],
            "decisions": (previous.get("decisions", []) + [{"date": today, "state": decision["state"],
                                                            "composite": decision["composite"],
                                                            "order": result["order"], "submitted": result["submitted"]}])[-400:],
        })
    if record_snapshot is not None and submit:
        record_snapshot(account, holdings, price=closes[-1] if closes else 0.0, now=now)
    return result


def _snapshot_recorder(account_id: str):
    """Write the Smart account's point to the shared snapshot store under its own mode."""
    from reporting import snapshot_store

    def record(account: dict, holdings: float, *, price: float, now: datetime) -> None:
        equity = float(account["equity"])
        last_equity = float(account.get("last_equity") or 0)
        daily = equity - last_equity if last_equity > 0 else None
        invested = abs(holdings * price)
        snapshot = {
            "date": now.astimezone(ET).strftime("%Y-%m-%d"),
            "timestamp": now.astimezone(ET).isoformat(),
            "snapshot_kind": "intraday",
            "trading_mode": "smart",
            "account_id": account_id,
            "equity": equity,
            "cash": equity - invested,
            "invested": invested,
            "position_count": 1 if holdings else 0,
            "daily_pnl": daily,
            "daily_pnl_pct": round(daily / last_equity * 100, 4) if daily is not None else None,
        }
        connection = snapshot_store.connect()
        try:
            snapshot_store.insert(connection, snapshot, trading_mode="smart", account_id=account_id)
        finally:
            connection.close()
    return record


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Smart factor: one per-name decision per trading day")
    parser.add_argument("--submit", action="store_true", help="place the order; without it the run only plans")
    args = parser.parse_args(argv)
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
    broker = SmartAlpaca()
    try:
        result = run(submit=args.submit, broker=broker, record_snapshot=_snapshot_recorder(broker.account_id))
    except Exception as exc:
        LOG.error("Smart run failed: %s: %s", type(exc).__name__, exc)
        return 1
    print(json.dumps(result, sort_keys=True, default=str), flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
