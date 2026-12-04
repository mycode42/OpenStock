"""Intraday SPCX pullback runner for the isolated Smart Alpaca paper account."""

from __future__ import annotations

import argparse
import hashlib
import json
import logging
import math
import sys
from datetime import datetime, time, timedelta, timezone
from pathlib import Path
from zoneinfo import ZoneInfo

from smart import config, factors, pullback_candidate as candidate
from smart.broker import SmartAlpaca, window_start
from market.store import SQLiteBarStore
from portfolio.config import get_algo_execution_settings, get_cash_reserve_settings, is_cash_proxy
from strategies.runner.cash_reserve import plan_cash_reserve, plan_entry_cash
from runtime.atomic import atomic_write_json
from runtime.paths import DATA_DIR

LOG = logging.getLogger("smart")
ET = ZoneInfo("America/New_York")
STATE_PATH = DATA_DIR / "smart" / "state.json"
BAR_TIMEFRAME = "5Min"
BAR_MINUTES = 5
QUOTE_MAX_AGE_SECONDS = 120
TERMINAL = {"filled", "canceled", "expired", "rejected"}


def load_state(path: Path = STATE_PATH) -> dict:
    if not path.exists():
        return {"strategy": config.STRATEGY_ID, "decisions": []}
    try:
        state = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        raise RuntimeError("Smart state file is unreadable; refusing to trade without cycle state")
    if not isinstance(state, dict):
        raise RuntimeError("Smart state file is malformed; refusing to trade without cycle state")
    state.setdefault("decisions", [])
    return state


def _stamp(bar: dict) -> datetime:
    value = datetime.fromisoformat(str(bar["t"]).replace("Z", "+00:00"))
    if value.tzinfo is None or value.utcoffset() is None:
        raise ValueError("Smart bar timestamps must include a timezone")
    return value.astimezone(timezone.utc)


def _completed_daily_bars(bars: list[dict], now: datetime) -> list[dict]:
    today = now.astimezone(ET).date().isoformat()
    return [bar for bar in bars if str(bar.get("t", ""))[:10] < today]


def _completed_intraday_bars(bars: list[dict], now: datetime) -> list[dict]:
    complete = []
    for bar in bars:
        started = _stamp(bar)
        local = started.astimezone(ET)
        if not (time(4, 0) <= local.time() < time(20, 0)):
            continue
        if started + timedelta(minutes=BAR_MINUTES) > now.astimezone(timezone.utc):
            continue
        complete.append({**bar, "_started": started, "_local": local})
    return complete


def _client_order_id(signal_key: str) -> str:
    return "smart-" + hashlib.sha256(signal_key.encode()).hexdigest()[:30]


def _cent_up(price: float) -> float:
    return math.ceil(price * 100 - 1e-10) / 100


def _cent_down(price: float) -> float:
    return math.floor(price * 100 + 1e-10) / 100


def _cash_reserve_order(
    broker: SmartAlpaca, *, equity: float, cash: float, invested_value: float,
    proxy_qty: int, settings: dict, now: datetime, entry_notional: float = 0.0,
) -> tuple[dict | None, str | None]:
    """Plan one regular-session SGOV limit order, optionally freeing entry cash."""
    if not settings.get("enabled"):
        return None, None
    symbol = str(settings.get("proxy_symbol") or "SGOV").upper()
    bid, ask = broker.bid_ask(symbol, max_age_seconds=QUOTE_MAX_AGE_SECONDS)
    mid = (bid + ask) / 2
    spread = (ask - bid) / mid if mid > 0 else math.inf
    if mid <= 0 or spread > candidate.MAX_QUOTE_SPREAD_PCT / 100:
        raise ValueError("SGOV quote spread exceeds the 1% safety limit")
    band = float(get_algo_execution_settings()["entry_limit_band_bps"]) / 10_000
    buy_limit = _cent_up(ask * (1 + band))
    sell_limit = max(0.01, _cent_down(bid * (1 - band)))

    if entry_notional > 0:
        plan = plan_entry_cash(
            equity=equity, cash=cash, entry_notional=entry_notional,
            min_cash_pct=float(settings["reserve_pct"]), proxy_price=sell_limit,
            proxy_qty=proxy_qty,
        )
        if plan["sell_qty"] <= 0:
            return None, "SGOV cannot raise enough settled cash for this entry"
        action, quantity = "sell", plan["sell_qty"]
        reason = "cash reserve sale to fund a Smart entry"
    else:
        plan = plan_cash_reserve(
            equity=equity, cash=cash, invested_value=invested_value,
            proxy_price=mid, proxy_qty=proxy_qty, config=settings,
            buy_limit_price=buy_limit, sell_limit_price=sell_limit,
        )
        if plan["action"] == "hold":
            return None, None
        action, quantity = plan["action"], plan["qty"]
        reason = plan["reason"]

    limit_price = buy_limit if action == "buy" else sell_limit
    quantity = min(int(quantity), math.floor(candidate.MAX_ORDER_NOTIONAL_USD / limit_price))
    if quantity <= 0:
        return None, "cash reserve amount is below one share or the per-order cap"
    stamp = now.astimezone(ET).strftime("%Y%m%d%H%M")
    order = _order_for(
        symbol, quantity, action, limit_price,
        f"cash_reserve:{action}:{stamp}:{quantity}", extended_hours=False,
    )
    return order, reason


def _calendar_time(value: object) -> time | None:
    if isinstance(value, time):
        return value.replace(tzinfo=None)
    text = str(value or "").strip()
    try:
        if len(text) == 4 and text.isdigit():
            return time(int(text[:2]), int(text[2:]))
        return time.fromisoformat(text).replace(tzinfo=None)
    except ValueError:
        return None


def _session_phase(local: datetime, calendar: dict | None) -> str:
    """Classify a weekday trading window using Alpaca's session calendar."""
    if not isinstance(calendar, dict) or str(calendar.get("date", "")) != local.date().isoformat():
        return "CLOSED"
    regular_open = _calendar_time(calendar.get("open"))
    regular_close = _calendar_time(calendar.get("close"))
    if regular_open is None or regular_close is None or regular_open >= regular_close:
        return "CLOSED"
    current = local.time().replace(tzinfo=None)
    if time(4, 0) <= current < regular_open:
        return "PREMARKET"
    if regular_open <= current < regular_close:
        return "REGULAR"
    if regular_close <= current < time(20, 0):
        return "AFTER_HOURS"
    return "CLOSED"


def _order_for(symbol: str, qty: float, side: str, limit: float, signal_key: str,
               *, extended_hours: bool = True) -> dict:
    return {
        "symbol": symbol,
        "qty": f"{qty:.6f}".rstrip("0").rstrip("."),
        "side": side,
        "type": "limit",
        "limit_price": f"{_cent_up(limit):.2f}",
        "time_in_force": "day",
        "extended_hours": extended_hours,
        "client_order_id": _client_order_id(signal_key),
    }


def _daily_bars(
    broker: SmartAlpaca, store: SQLiteBarStore | None, symbol: str, *, now: datetime,
) -> list[dict]:
    """Refresh a short tail from Alpaca and combine it with this symbol's stored history."""
    start = window_start(now)
    cached: list[dict] = []
    if store is not None:
        try:
            cached = store.bars(
                [symbol], feed="sip", timeframe="1Day", start=start.date().isoformat(),
                end=now.date().isoformat(), adjustment="split",
            ).get(symbol, [])
        except Exception as exc:
            LOG.warning("Smart daily history cache unavailable for %s: %s", symbol, type(exc).__name__)

    fetch_start = start
    if cached:
        latest_cached = max(_stamp(bar) for bar in cached)
        fetch_start = max(start, latest_cached - timedelta(days=7))
    fetched = broker.bars(
        symbol, start=fetch_start, timeframe="1Day", end=now, adjustment="split",
    )
    merged = {_stamp(bar): bar for bar in cached}
    merged.update({_stamp(bar): bar for bar in fetched})
    rows = [merged[stamp] for stamp in sorted(merged)]
    if store is not None and fetched:
        try:
            store.write_bars(
                {symbol: fetched}, feed="sip", timeframe="1Day", adjustment="split",
                requested_start=fetch_start.isoformat(), requested_end=now.isoformat(),
            )
        except Exception as exc:
            LOG.warning("Smart daily history cache write failed for %s: %s", symbol, type(exc).__name__)
    return rows


def _position_for(positions: list[dict], symbol: str) -> dict | None:
    for row in positions:
        if str(row.get("symbol", "")).upper() == symbol:
            try:
                qty = float(row.get("qty") or 0)
                average = float(row.get("avg_entry_price") or 0)
            except (TypeError, ValueError):
                continue
            if qty > 0 and average > 0:
                return {**row, "qty_number": qty, "average_number": average}
    return None


def _position_snapshot(positions: list[dict]) -> list[dict]:
    """Keep display-safe values for the Smart account's read-only dashboard."""
    output = []
    for row in positions:
        if not isinstance(row, dict):
            continue
        symbol = str(row.get("symbol") or "").strip().upper()
        try:
            quantity = float(row.get("qty") or 0)
        except (TypeError, ValueError, OverflowError):
            continue
        if not symbol or not math.isfinite(quantity) or quantity == 0:
            continue
        item = {"symbol": symbol, "qty": quantity}
        for field in ("avg_entry_price", "current_price", "market_value", "unrealized_pl", "unrealized_plpc"):
            try:
                value = float(row[field])
            except (KeyError, TypeError, ValueError, OverflowError):
                continue
            if math.isfinite(value):
                item[field] = value
        output.append(item)
    return output


def _reconcile_pending(state: dict, broker: SmartAlpaca, actual_position: dict | None, today: str) -> None:
    pending = state.get("pending_order")
    if not isinstance(pending, dict):
        return
    remote = broker.order_by_client_id(str(pending.get("client_order_id", "")))
    if not remote:
        return
    status = str(remote.get("status", "")).lower()
    if status not in TERMINAL:
        return
    try:
        filled = float(remote.get("filled_qty") or 0)
        fill_price = float(remote.get("filled_avg_price") or pending.get("limit_price") or 0)
    except (TypeError, ValueError):
        filled, fill_price = 0.0, 0.0

    side = pending.get("side")
    if status == "filled" and filled <= 0:
        return
    if side == "buy" and filled > 0 and actual_position is None:
        return
    if side == "sell" and filled > 0:
        before = float(pending.get("position_qty_before") or 0)
        expected_remaining = max(0.0, before - filled)
        actual_remaining = actual_position.get("qty_number", 0) if actual_position else 0.0
        if actual_remaining > expected_remaining + 1e-6:
            return
    position_state = state.get("position") if isinstance(state.get("position"), dict) else None
    pending_symbol = str(pending.get("symbol") or (position_state or {}).get("symbol") or config.UNIVERSE[0]).upper()
    if side == "buy" and filled > 0 and fill_price > 0:
        if position_state is None:
            position_state = {
                "symbol": pending_symbol,
                "anchor": pending.get("anchor"),
                "cycle_start_free_cash": pending.get("cycle_start_free_cash"),
                "partial_trim_sold": False,
            }
        position_state["symbol"] = pending_symbol
        position_state["last_buy_price"] = fill_price
        position_state["last_buy_date"] = str(pending.get("trade_date") or today)
        position_state["last_trade_date"] = str(pending.get("trade_date") or today)
        state["position"] = position_state
    elif side == "buy" and filled <= 0 and actual_position is None:
        if position_state is not None and not position_state.get("last_buy_date"):
            state["position"] = None
    elif side == "sell" and filled > 0:
        if pending.get("reason") == "sideways_trim_1pct" and position_state is not None:
            position_state["partial_trim_sold"] = True
            position_state["last_trade_date"] = str(pending.get("trade_date") or today)
            state["position"] = position_state
        remaining = actual_position.get("qty_number", 0) if actual_position else 0
        before = float(pending.get("position_qty_before") or 0)
        if remaining <= 0 or (before > 0 and filled >= before):
            state["position"] = None
            state["last_flatten_date"] = str(pending.get("trade_date") or today)
            state["last_flatten_symbol"] = pending_symbol
    state["pending_order"] = None
    state["last_order_status"] = status


def _record_decision(state: dict, decision: dict) -> None:
    history = state.get("decisions") if isinstance(state.get("decisions"), list) else []
    history.append(decision)
    state["decisions"] = history[-1500:]


def run(*, submit: bool, now: datetime | None = None, broker: SmartAlpaca | None = None,
        state_path: Path = STATE_PATH, record_snapshot=None,
        daily_store: SQLiteBarStore | None = None) -> dict:
    now = now or datetime.now(timezone.utc)
    if now.tzinfo is None or now.utcoffset() is None:
        raise ValueError("run time must be timezone-aware")
    local = now.astimezone(ET)
    today = local.date().isoformat()
    client = broker or SmartAlpaca()
    previous = load_state(state_path)
    if previous.get("strategy") not in {config.STRATEGY_ID, *config.LEGACY_STRATEGY_IDS}:
        previous = {"decisions": []}
    state = {**previous, "strategy": config.STRATEGY_ID}
    symbol_states = state.get("symbols") if isinstance(state.get("symbols"), dict) else {}
    symbol_states = dict(symbol_states)
    legacy_scan_fields = ("last_processed_bar", "last_factor_score", "last_reference_high")
    for index, symbol in enumerate(config.UNIVERSE):
        if not isinstance(symbol_states.get(symbol), dict):
            symbol_states[symbol] = {
                key: state[key] for key in legacy_scan_fields
                if index == 0 and key in state
            }
    state["symbols"] = symbol_states

    # Use Alpaca's calendar for premarket and after-hours; retain regular-only fakes.
    market_clock = client.market_clock() if hasattr(client, "market_clock") else {
        "is_open": time(9, 30) <= local.time() < time(16)
    }
    if hasattr(client, "market_calendar"):
        session_phase = _session_phase(local, client.market_calendar(today))
        if session_phase == "REGULAR" and not market_clock.get("is_open"):
            session_phase = "CLOSED"
    else:
        session_phase = "REGULAR" if market_clock.get("is_open") else "CLOSED"
    if session_phase == "CLOSED":
        result = {"date": today, "timestamp": local.isoformat(), "strategy": config.STRATEGY_ID,
                  "session_phase": session_phase, "market_open": False,
                  "submitted": False, "order": None, "note": "Smart extended-hours session is closed"}
        if submit:
            state.update({"last_run_at": result["timestamp"], "session_phase": session_phase,
                          "market_open": False})
            atomic_write_json(state_path, state)
        return result

    account = client.verify_account()
    positions = client.positions()
    held_rows = []
    reserve_rows = []
    foreign_positions = []
    for row in positions:
        try:
            qty = float(row.get("qty") or 0)
        except (TypeError, ValueError):
            continue
        if qty <= 0:
            continue
        name = str(row.get("symbol", "")).upper()
        if name in config.UNIVERSE:
            held_rows.append(row)
        elif is_cash_proxy(name):
            reserve_rows.append(row)
        else:
            foreign_positions.append(name)
    cash_proxy_qty = sum(max(0, math.floor(float(row.get("qty") or 0))) for row in reserve_rows)
    cash_proxy_value = sum(max(0.0, float(row.get("market_value") or 0)) for row in reserve_rows)
    cash_reserve_settings = get_cash_reserve_settings()

    contexts = {}
    symbol_results = {}
    for symbol in config.UNIVERSE:
        symbol_state = symbol_states[symbol]
        context = {
            "daily_bars": [], "intraday_bars": [], "highs": [], "closes": [],
            "volumes": [], "factor_score": None, "anchor": None, "latest_bar": None,
            "bar_age": None, "fresh": False, "is_new_bar": False, "process_bar_time": None,
            "error": None,
        }
        try:
            daily_raw = _daily_bars(client, daily_store, symbol, now=now)
            daily_bars = _completed_daily_bars(daily_raw, now)
            intraday_raw = client.bars(
                symbol,
                start=local.replace(hour=4, minute=0, second=0, microsecond=0).astimezone(timezone.utc),
                timeframe=BAR_TIMEFRAME,
                end=now,
                adjustment="split",
            )
            intraday_bars = _completed_intraday_bars(intraday_raw, now)
            highs = [float(bar["h"]) for bar in daily_bars if bar.get("h") is not None]
            closes = [float(bar["c"]) for bar in daily_bars if bar.get("c") is not None]
            volumes = [float(bar["v"]) for bar in daily_bars if bar.get("v") is not None]
            factor_score = factors.score(closes, volumes)["composite"]
            anchor = candidate.reference_high(highs)
            latest_bar = intraday_bars[-1] if intraday_bars else None
            bar_age = None
            fresh = False
            if latest_bar:
                bar_age = (now.astimezone(timezone.utc) -
                           (latest_bar["_started"] + timedelta(minutes=BAR_MINUTES))).total_seconds()
                fresh = 0 <= bar_age <= 12 * 60
            process_bar_time = _stamp(latest_bar).isoformat() if latest_bar else None
            old_bar_time = symbol_state.get("last_processed_bar")
            is_new_bar = bool(latest_bar and fresh and process_bar_time != old_bar_time)
            context.update({
                "daily_bars": daily_bars, "intraday_bars": intraday_bars, "highs": highs,
                "closes": closes, "volumes": volumes, "factor_score": factor_score,
                "anchor": anchor, "latest_bar": latest_bar, "bar_age": bar_age,
                "fresh": fresh, "is_new_bar": is_new_bar, "process_bar_time": process_bar_time,
            })
        except Exception as exc:  # One provider failure must not stop the other symbol's scan.
            LOG.warning("Smart data unavailable for %s: %s: %s", symbol, type(exc).__name__, exc)
            context["error"] = f"market data unavailable: {type(exc).__name__}"
        contexts[symbol] = context
        symbol_results[symbol] = {
            "date": today,
            "timestamp": local.isoformat(),
            "strategy": config.STRATEGY_ID,
            "session_phase": session_phase,
            "symbol": symbol,
            "market_open": True,
            "bars_as_of": _stamp(context["latest_bar"]).isoformat() if context["latest_bar"] else None,
            "bar_age_seconds": round(context["bar_age"]) if context["bar_age"] is not None else None,
            "factor_score": context["factor_score"],
            "reference_high": context["anchor"],
            "completed_sessions": len(highs),
            "required_sessions": candidate.REFERENCE_SESSIONS,
            "order": None,
            "submitted": False,
            "note": context["error"],
        }
        if not context["error"] and not context["anchor"]:
            symbol_results[symbol]["note"] = (
                f"waiting for {candidate.REFERENCE_SESSIONS} completed sessions for H20 "
                f"({len(highs)} available)"
            )
        elif not context["error"] and not context["fresh"]:
            symbol_results[symbol]["note"] = "no fresh completed extended-session 5-minute bar"

    try:
        cash = float(account.get("cash") or 0)
        equity = float(account.get("equity") or 0)
    except (TypeError, ValueError):
        raise ValueError("Smart paper account returned invalid cash or equity")
    free_cash = cash + cash_proxy_value

    pending = state.get("pending_order") if isinstance(state.get("pending_order"), dict) else None
    stored_position_state = state.get("position") if isinstance(state.get("position"), dict) else None
    pending_symbol = str((pending or {}).get("symbol") or
                         (stored_position_state or {}).get("symbol") or config.UNIVERSE[0]).upper()
    position_symbol = str(held_rows[0].get("symbol", "")).upper() if held_rows else None
    if position_symbol is None and pending:
        position_symbol = pending_symbol
    if position_symbol is None and stored_position_state:
        position_symbol = str(stored_position_state.get("symbol") or config.UNIVERSE[0]).upper()
    if position_symbol not in config.UNIVERSE:
        position_symbol = None
    position = _position_for(positions, position_symbol) if position_symbol else None
    if pending:
        _reconcile_pending(state, client, position, today)
        pending = state.get("pending_order") if isinstance(state.get("pending_order"), dict) else None
        stored_position_state = state.get("position") if isinstance(state.get("position"), dict) else None
    position_state = stored_position_state
    if position:
        if position_state is None or str(position_state.get("symbol") or position_symbol).upper() != position_symbol:
            position_state = {
                "symbol": position_symbol,
                "anchor": contexts[position_symbol]["anchor"],
                "cycle_start_free_cash": None,
                "last_buy_price": position["average_number"],
                "last_buy_date": None,
                "last_trade_date": None,
                "partial_trim_sold": False,
                "inherited": True,
            }
            state["position"] = position_state
        else:
            position_state["symbol"] = position_symbol
    elif not pending:
        if position_state is not None:
            flattened_symbol = str(position_state.get("symbol") or position_symbol or config.UNIVERSE[0]).upper()
            state["last_flatten_date"] = state.get("last_flatten_date") or today
            state["last_flatten_symbol"] = state.get("last_flatten_symbol") or flattened_symbol
        position_state = None
        state["position"] = None
        position_symbol = None

    holdings = float(position["qty_number"]) if position else 0.0
    average_entry = float(position["average_number"]) if position else 0.0
    open_orders = client.open_orders()
    reserve_orders_open = [order for order in open_orders if is_cash_proxy(order.get("symbol"))]
    universe_orders_open = [order for order in open_orders if not is_cash_proxy(order.get("symbol"))]
    allocation_note = None
    if len(held_rows) > 1:
        allocation_note = "Smart holds more than one universe name; manual review required"
    elif held_rows and position is None:
        allocation_note = "Smart universe position has invalid quantity or cost basis"
    elif foreign_positions:
        allocation_note = "Smart account has a position outside its configured universe"

    # If flat, rank valid signals by desired deployment, then factor score; one account
    # cycle remains active at a time so names never claim the same cash twice.
    entry_candidates = []
    if not position and not pending:
        for index, symbol in enumerate(config.UNIVERSE):
            context = contexts[symbol]
            if not context["is_new_bar"] or not context["anchor"]:
                continue
            last_flatten_symbol = str(state.get("last_flatten_symbol") or config.UNIVERSE[0]).upper()
            if symbol == last_flatten_symbol and today <= str(state.get("last_flatten_date") or ""):
                symbol_results[symbol]["note"] = "waiting until the next session after the last exit"
                continue
            intraday = context["intraday_bars"]
            session_low = min(float(bar["l"]) for bar in intraday)
            session_high = max(float(bar["h"]) for bar in intraday)
            signal = candidate.entry_signal(
                price=float(context["latest_bar"]["c"]), anchor=float(context["anchor"]),
                session_low=session_low, session_high=session_high,
            )
            if signal is None:
                symbol_results[symbol]["note"] = "no H20 pullback signal"
                continue
            target_fraction = candidate.target_deployment_fraction(signal.drawdown, context["factor_score"])
            factor_rank = context["factor_score"] if context["factor_score"] is not None else 0.5
            entry_candidates.append((target_fraction, signal.drawdown, factor_rank, -index, symbol, signal))

    selected_symbol = position_symbol or (entry_candidates[0][4] if entry_candidates else config.UNIVERSE[0])
    selected_context = contexts[selected_symbol]
    selected_result = symbol_results[selected_symbol]
    order_to_send = None
    order_reason = None
    order_kind = "strategy"
    entry_funding_waiting = False
    next_position_state = position_state
    funding_reservation = state.get("cash_reserve_funding_entry")
    funding_reservation_waiting = isinstance(funding_reservation, dict)
    funding_bar_advanced = False
    if funding_reservation_waiting:
        funding_symbol = str(funding_reservation.get("symbol") or "").upper()
        funding_context = contexts.get(funding_symbol)
        funding_bar_advanced = bool(
            funding_context and funding_context["is_new_bar"]
            and funding_context["process_bar_time"]
            and funding_context["process_bar_time"] != funding_reservation.get("bar_timestamp")
        )

    if allocation_note:
        selected_result["note"] = allocation_note
    elif universe_orders_open or pending:
        selected_result["note"] = "an earlier Smart universe order is still open"
    elif reserve_orders_open:
        selected_result["note"] = "an SGOV cash reserve order is still open"
    elif position:
        context = contexts[selected_symbol]
        if not context["latest_bar"] or not context["fresh"]:
            selected_result["note"] = "no fresh completed extended-session 5-minute bar"
        elif average_entry > 0:
            intraday_bars = context["intraday_bars"]
            targets = candidate.target_prices(average_entry)
            full_exit_seen = any(
                float(bar.get("h") or 0) >= targets["full_exit"] * (1 + candidate.EXECUTION_SLIPPAGE_BPS / 10_000)
                for bar in intraday_bars
            )
            sideways_target_seen = any(
                float(bar.get("h") or 0) >= targets["sideways_trim"] * (1 + candidate.EXECUTION_SLIPPAGE_BPS / 10_000)
                for bar in intraday_bars
            )
            reason = "profit_target_5pct" if full_exit_seen else None
            sell_qty = holdings if full_exit_seen else 0.0
            sell_limit = targets["full_exit"] if full_exit_seen else 0.0
            if not full_exit_seen and sideways_target_seen and not position_state.get("partial_trim_sold"):
                reason = "sideways_trim_1pct"
                sell_qty = min(holdings, max(1.0, math.floor(holdings * candidate.SIDEWAYS_SELL_FRACTION)))
                sell_limit = targets["sideways_trim"]
            if reason and sell_qty > 0:
                sell_qty = min(sell_qty, math.floor(candidate.MAX_ORDER_NOTIONAL_USD / _cent_up(sell_limit)))
                if sell_qty > 0:
                    minute_key = local.strftime("%Y-%m-%dT%H:%M")
                    order_to_send = _order_for(selected_symbol, sell_qty, "sell", sell_limit,
                                               f"{reason}:{minute_key}:{sell_qty}")
                    order_reason = reason
                    selected_result["signal"] = reason
            elif context["is_new_bar"]:
                anchor = float(position_state.get("anchor") or context["anchor"] or 0)
                session_low = min(float(bar["l"]) for bar in intraday_bars)
                session_high = max(float(bar["h"]) for bar in intraday_bars)
                signal = candidate.entry_signal(
                    price=float(context["latest_bar"]["c"]), anchor=anchor,
                    session_low=session_low, session_high=session_high,
                ) if anchor > 0 else None
                if signal and not position_state.get("inherited") and candidate.add_is_eligible(
                    current_price=signal.signal_close,
                    last_buy_price=float(position_state.get("last_buy_price") or 0),
                ):
                    cycle_cash = float(position_state.get("cycle_start_free_cash") or 0)
                    target_fraction = candidate.target_deployment_fraction(signal.drawdown, context["factor_score"])
                    target_basis = cycle_cash * target_fraction
                    current_basis = holdings * average_entry
                    needed = min(target_basis - current_basis, free_cash, candidate.MAX_ORDER_NOTIONAL_USD)
                    if needed > 0:
                        try:
                            bid, ask = client.bid_ask(selected_symbol, max_age_seconds=QUOTE_MAX_AGE_SECONDS)
                            maximum_price = signal.signal_close * (1 + candidate.EXECUTION_SLIPPAGE_BPS / 10_000)
                            spread = (ask - bid) / ((ask + bid) / 2) if ask + bid > 0 else math.inf
                            buy_limit = _cent_up(ask)
                            qty = min(math.floor(min(needed, candidate.MAX_ORDER_NOTIONAL_USD) / buy_limit),
                                      math.floor(candidate.MAX_ORDER_NOTIONAL_USD / buy_limit))
                            if ask > maximum_price:
                                selected_result["note"] = "ask moved more than 25 bp above the signal close"
                            elif spread > candidate.MAX_QUOTE_SPREAD_PCT / 100:
                                selected_result["note"] = "quote spread exceeds the 1% safety limit"
                            elif qty <= 0:
                                selected_result["note"] = "the confidence-sized buy is below one share"
                            else:
                                order_to_send = _order_for(selected_symbol, qty, "buy", buy_limit,
                                                           f"entry:{context['process_bar_time']}:{qty}")
                                order_reason = "h20_pullback_add"
                                next_position_state = {**position_state, "anchor": anchor,
                                                       "cycle_start_free_cash": cycle_cash}
                                selected_result["signal"] = order_reason
                                selected_result["entry"] = {
                                    "drawdown_pct": round(signal.drawdown * 100, 3),
                                    "confidence_pct": round(signal.confidence * 100, 1),
                                    "target_deployment_pct": round(target_fraction * 100, 2),
                                    "target_cost_basis_usd": round(target_basis, 2),
                                    "bid": bid, "ask": ask, "spread_pct": round(spread * 100, 3),
                                }
                        except (ValueError, RuntimeError) as exc:
                            selected_result["note"] = f"buy skipped: {exc}"
    elif not position and not pending and not allocation_note:
        for target_fraction, _, _, _, symbol, signal in sorted(entry_candidates, reverse=True):
            context = contexts[symbol]
            candidate_result = symbol_results[symbol]
            target_basis = free_cash * target_fraction
            try:
                bid, ask = client.bid_ask(symbol, max_age_seconds=QUOTE_MAX_AGE_SECONDS)
                maximum_price = signal.signal_close * (1 + candidate.EXECUTION_SLIPPAGE_BPS / 10_000)
                spread = (ask - bid) / ((ask + bid) / 2) if ask + bid > 0 else math.inf
                buy_limit = _cent_up(ask)
                qty = min(math.floor(min(target_basis, free_cash, candidate.MAX_ORDER_NOTIONAL_USD) / buy_limit),
                          math.floor(candidate.MAX_ORDER_NOTIONAL_USD / buy_limit))
                if ask > maximum_price:
                    candidate_result["note"] = "ask moved more than 25 bp above the signal close"
                    continue
                if spread > candidate.MAX_QUOTE_SPREAD_PCT / 100:
                    candidate_result["note"] = "quote spread exceeds the 1% safety limit"
                    continue
                if qty <= 0:
                    candidate_result["note"] = "the confidence-sized buy is below one share"
                    continue
                selected_symbol = symbol
                selected_context = context
                selected_result = candidate_result
                order_to_send = _order_for(symbol, qty, "buy", buy_limit,
                                           f"entry:{context['process_bar_time']}:{qty}")
                order_reason = "h20_pullback_entry"
                next_position_state = {
                    "symbol": symbol,
                    "anchor": context["anchor"],
                    "cycle_start_free_cash": free_cash,
                    "last_buy_price": None,
                    "last_buy_date": None,
                    "last_trade_date": None,
                    "partial_trim_sold": False,
                }
                candidate_result["signal"] = order_reason
                candidate_result["entry"] = {
                    "drawdown_pct": round(signal.drawdown * 100, 3),
                    "confidence_pct": round(signal.confidence * 100, 1),
                    "target_deployment_pct": round(target_fraction * 100, 2),
                    "target_cost_basis_usd": round(target_basis, 2),
                    "bid": bid, "ask": ask, "spread_pct": round(spread * 100, 3),
                }
                break
            except (ValueError, RuntimeError) as exc:
                candidate_result["note"] = f"buy skipped: {exc}"

    if order_to_send and order_kind == "strategy" and order_to_send["side"] == "buy" and cash_reserve_settings.get("enabled"):
        entry_notional = float(order_to_send["qty"]) * float(order_to_send["limit_price"])
        reserve_floor = float(cash_reserve_settings["reserve_pct"]) * equity
        if cash + 1e-8 < entry_notional + reserve_floor:
            entry_funding_waiting = True
            if session_phase == "REGULAR" and cash_proxy_qty > 0:
                try:
                    reserve_order, reserve_reason = _cash_reserve_order(
                        client, equity=equity, cash=cash,
                        invested_value=sum(abs(float(row.get("market_value") or 0)) for row in held_rows),
                        proxy_qty=cash_proxy_qty, settings=cash_reserve_settings, now=now,
                        entry_notional=entry_notional,
                    )
                except (ValueError, RuntimeError) as exc:
                    reserve_order, reserve_reason = None, str(exc)
                if reserve_order:
                    order_to_send = reserve_order
                    order_reason = "cash_reserve_fund_entry"
                    order_kind = "cash_reserve"
                    selected_result["note"] = "Selling SGOV first; the Smart entry waits for settled cash"
                    selected_result["signal"] = order_reason
                else:
                    order_to_send = None
                    selected_result["note"] = reserve_reason or "SGOV cannot fund this Smart entry"
            else:
                order_to_send = None
                selected_result["note"] = "Smart entry waits for regular-session SGOV liquidity"

    # Keep sale proceeds in cash until the next completed bar has had a chance
    # to submit the entry. Otherwise the idle-cash planner immediately buys the
    # same SGOV shares back while the entry waits for its next 5-minute bar.
    if funding_reservation_waiting and funding_bar_advanced and order_reason != "cash_reserve_fund_entry":
        state.pop("cash_reserve_funding_entry", None)
        funding_reservation_waiting = False

    if (not order_to_send and not entry_funding_waiting and not funding_reservation_waiting
            and not open_orders and not pending
            and not allocation_note and session_phase == "REGULAR"):
        try:
            reserve_order, reserve_reason = _cash_reserve_order(
                client, equity=equity, cash=cash,
                invested_value=sum(abs(float(row.get("market_value") or 0)) for row in held_rows),
                proxy_qty=cash_proxy_qty, settings=cash_reserve_settings, now=now,
            )
        except (ValueError, RuntimeError) as exc:
            reserve_order, reserve_reason = None, str(exc)
        if reserve_order:
            order_to_send = reserve_order
            order_reason = "cash_reserve"
            order_kind = "cash_reserve"
            selected_result["note"] = f"SGOV cash reserve: {reserve_reason}"

    if not order_to_send and selected_result["note"] is None:
        selected_result["note"] = "position held; no profit target reached" if position else "no H20 pullback signal"

    if order_to_send and order_kind == "strategy":
        selected_result["order"] = order_to_send
        selected_result["order_reason"] = order_reason

    result = {
        "date": today,
        "timestamp": local.isoformat(),
        "strategy": config.STRATEGY_ID,
        "session_phase": session_phase,
        "symbol": selected_symbol,
        "market_open": True,
        "market_clock": {key: market_clock.get(key) for key in ("next_open", "next_close")},
        "bars_as_of": selected_result["bars_as_of"],
        "bar_age_seconds": selected_result["bar_age_seconds"],
        "factor_score": selected_result["factor_score"],
        "reference_high": position_state.get("anchor") if position_state else selected_context["anchor"],
        "holdings": holdings if position and position_symbol == selected_symbol else 0.0,
        "average_entry": average_entry or None if position and position_symbol == selected_symbol else None,
        "equity": equity,
        "cash": cash,
        "free_cash": free_cash,
        "cash_proxy_value": cash_proxy_value,
        "results": symbol_results,
        "order": order_to_send,
        "submitted": False,
        "note": selected_result["note"],
    }
    if selected_result.get("signal"):
        result["signal"] = selected_result["signal"]
    if selected_result.get("entry"):
        result["entry"] = selected_result["entry"]
    if order_reason:
        result["order_reason"] = order_reason

    if order_to_send and submit:
        existing = client.order_by_client_id(order_to_send["client_order_id"])
        if existing:
            result["note"] = "this signal already has an Alpaca order"
            selected_result["note"] = result["note"]
            result["broker_order"] = {"id": existing.get("id"), "status": existing.get("status")}
            if order_reason == "cash_reserve_fund_entry":
                state["cash_reserve_funding_entry"] = {
                    "symbol": selected_symbol,
                    "bar_timestamp": selected_context["process_bar_time"],
                    "client_order_id": order_to_send["client_order_id"],
                }
        else:
            response = client.submit_order(order_to_send)
            result["submitted"] = True
            selected_result["submitted"] = True
            result["broker_order"] = {"id": response.get("id"), "status": response.get("status")}
            if order_kind == "strategy":
                state.pop("cash_reserve_funding_entry", None)
                state["pending_order"] = {
                    "client_order_id": order_to_send["client_order_id"],
                    "symbol": selected_symbol,
                    "side": order_to_send["side"],
                    "limit_price": float(order_to_send["limit_price"]),
                    "trade_date": today,
                    "reason": order_reason,
                    "anchor": (next_position_state or {}).get("anchor"),
                    "cycle_start_free_cash": (next_position_state or {}).get("cycle_start_free_cash"),
                    "position_qty_before": holdings if position else 0.0,
                }
                if order_to_send["side"] == "buy":
                    state["position"] = next_position_state
                    position_state = next_position_state
                decision_symbol = selected_symbol
                decision_state = "long" if order_to_send["side"] == "buy" else "exit_pending"
                decision_composite = selected_result["factor_score"]
            else:
                if order_reason == "cash_reserve_fund_entry":
                    state["cash_reserve_funding_entry"] = {
                        "symbol": selected_symbol,
                        "bar_timestamp": selected_context["process_bar_time"],
                        "client_order_id": order_to_send["client_order_id"],
                    }
                decision_symbol = order_to_send["symbol"]
                decision_state = "cash"
                decision_composite = None
            _record_decision(state, {
                "date": today,
                "timestamp": result["timestamp"],
                "symbol": decision_symbol,
                "bar_timestamp": result["bars_as_of"],
                "state": decision_state,
                "composite": decision_composite,
                "reason": order_reason,
                "entry": selected_result.get("entry"),
                "order": order_to_send,
                "submitted": True,
            })
    elif order_to_send:
        result["note"] = "dry run: not submitted"
        selected_result["note"] = result["note"]

    any_new_bar = False
    for symbol, context in contexts.items():
        if context["latest_bar"] and context["process_bar_time"]:
            symbol_state = symbol_states[symbol]
            symbol_state["last_processed_bar"] = context["process_bar_time"]
            symbol_state["last_factor_score"] = context["factor_score"]
            symbol_state["last_reference_high"] = context["anchor"]
            any_new_bar = any_new_bar or context["is_new_bar"]
            if context["is_new_bar"] and not (result["submitted"] and order_kind == "strategy" and symbol == selected_symbol):
                if order_to_send and order_kind == "strategy" and symbol == selected_symbol:
                    continue
                current_position_for_symbol = bool(position and position_symbol == symbol)
                _record_decision(state, {
                    "date": today,
                    "timestamp": result["timestamp"],
                    "symbol": symbol,
                    "bar_timestamp": context["process_bar_time"],
                    "state": "long" if current_position_for_symbol else "flat",
                    "composite": context["factor_score"],
                    "reason": symbol_results[symbol].get("note") or
                              symbol_results[symbol].get("signal") or
                              ("position held" if current_position_for_symbol else "no H20 pullback signal"),
                    "order": None,
                    "submitted": False,
                })

    if submit:
        state["symbols"] = symbol_states
        primary_state = symbol_states[config.UNIVERSE[0]]
        state["last_processed_bar"] = primary_state.get("last_processed_bar")
        state["last_run_at"] = result["timestamp"]
        state["market_open"] = True
        state["session_phase"] = session_phase
        state["account_equity"] = equity
        state["account_cash"] = cash
        state["positions"] = _position_snapshot(positions)
        state["positions_as_of"] = result["timestamp"]
        state["last_factor_score"] = selected_result["factor_score"]
        state["last_reference_high"] = selected_result["reference_high"]
        atomic_write_json(state_path, state)
    if record_snapshot is not None and submit and any_new_bar:
        snapshot_price = float(selected_context["latest_bar"]["c"]) if selected_context["latest_bar"] else average_entry
        snapshot_holdings = holdings if position and position_symbol == selected_symbol else 0.0
        record_snapshot(
            account, snapshot_holdings, price=snapshot_price or 0.0, now=now,
            cash_proxy_value=cash_proxy_value,
        )
    return result

def _snapshot_recorder(account_id: str):
    """Write the Smart account's point to the shared snapshot store under its own mode."""
    from reporting import snapshot_store

    def record(account: dict, holdings: float, *, price: float, now: datetime,
               cash_proxy_value: float = 0.0) -> None:
        equity = float(account["equity"])
        cash = float(account.get("cash") or 0) + cash_proxy_value
        last_equity = float(account.get("last_equity") or 0)
        daily = equity - last_equity if last_equity > 0 else None
        invested = max(0.0, equity - cash)
        snapshot = {
            "date": now.astimezone(ET).strftime("%Y-%m-%d"),
            "timestamp": now.astimezone(ET).isoformat(),
            "snapshot_kind": "intraday",
            "trading_mode": "smart",
            "account_id": account_id,
            "equity": equity,
            "cash": cash,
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
    parser = argparse.ArgumentParser(description="Smart SPCX intraday pullback runner (paper account only)")
    parser.add_argument("--submit", action="store_true", help="place paper orders; without it the run only plans")
    args = parser.parse_args(argv)
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
    broker = SmartAlpaca()
    try:
        try:
            daily_store = SQLiteBarStore()
        except Exception as exc:
            LOG.warning("Smart daily history cache unavailable: %s", type(exc).__name__)
            daily_store = None
        result = run(
            submit=args.submit, broker=broker,
            record_snapshot=_snapshot_recorder(broker.account_id), daily_store=daily_store,
        )
    except Exception as exc:
        LOG.error("Smart run failed: %s: %s", type(exc).__name__, exc)
        return 1
    print(json.dumps(result, sort_keys=True, default=str), flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
