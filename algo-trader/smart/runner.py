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


def _order_for(symbol: str, qty: float, side: str, limit: float, signal_key: str) -> dict:
    return {
        "symbol": symbol,
        "qty": f"{qty:.6f}".rstrip("0").rstrip("."),
        "side": side,
        "type": "limit",
        "limit_price": f"{_cent_up(limit):.2f}",
        "time_in_force": "day",
        "extended_hours": True,
        "client_order_id": _client_order_id(signal_key),
    }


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
        state_path: Path = STATE_PATH, record_snapshot=None) -> dict:
    now = now or datetime.now(timezone.utc)
    if now.tzinfo is None or now.utcoffset() is None:
        raise ValueError("run time must be timezone-aware")
    local = now.astimezone(ET)
    today = local.date().isoformat()
    client = broker or SmartAlpaca()
    previous = load_state(state_path)
    if previous.get("strategy") != config.STRATEGY_ID:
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
        else:
            foreign_positions.append(name)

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
            daily_raw = client.bars(symbol, start=window_start(now), timeframe="1Day", end=now, adjustment="split")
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
            "order": None,
            "submitted": False,
            "note": context["error"],
        }
        if not context["error"] and not context["anchor"]:
            symbol_results[symbol]["note"] = "waiting for 20 completed sessions for H20"
        elif not context["error"] and not context["fresh"]:
            symbol_results[symbol]["note"] = "no fresh completed extended-session 5-minute bar"

    try:
        cash = float(account.get("cash") or 0)
        equity = float(account.get("equity") or 0)
    except (TypeError, ValueError):
        raise ValueError("Smart paper account returned invalid cash or equity")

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
    next_position_state = position_state

    if allocation_note:
        selected_result["note"] = allocation_note
    elif open_orders or pending:
        selected_result["note"] = "an earlier Smart universe order is still open"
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
                    needed = min(target_basis - current_basis, cash, candidate.MAX_ORDER_NOTIONAL_USD)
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
            target_basis = cash * target_fraction
            try:
                bid, ask = client.bid_ask(symbol, max_age_seconds=QUOTE_MAX_AGE_SECONDS)
                maximum_price = signal.signal_close * (1 + candidate.EXECUTION_SLIPPAGE_BPS / 10_000)
                spread = (ask - bid) / ((ask + bid) / 2) if ask + bid > 0 else math.inf
                buy_limit = _cent_up(ask)
                qty = min(math.floor(min(target_basis, cash, candidate.MAX_ORDER_NOTIONAL_USD) / buy_limit),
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
                    "cycle_start_free_cash": cash,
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

    if not order_to_send and selected_result["note"] is None:
        selected_result["note"] = "position held; no profit target reached" if position else "no H20 pullback signal"

    if order_to_send:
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
        else:
            response = client.submit_order(order_to_send)
            result["submitted"] = True
            selected_result["submitted"] = True
            result["broker_order"] = {"id": response.get("id"), "status": response.get("status")}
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
            _record_decision(state, {
                "date": today,
                "timestamp": result["timestamp"],
                "symbol": selected_symbol,
                "bar_timestamp": result["bars_as_of"],
                "state": "long" if order_to_send["side"] == "buy" else "exit_pending",
                "composite": selected_result["factor_score"],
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
            if context["is_new_bar"] and not (result["submitted"] and symbol == selected_symbol):
                if order_to_send and symbol == selected_symbol:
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
        state["last_factor_score"] = selected_result["factor_score"]
        state["last_reference_high"] = selected_result["reference_high"]
        atomic_write_json(state_path, state)
    if record_snapshot is not None and submit and any_new_bar:
        snapshot_price = float(selected_context["latest_bar"]["c"]) if selected_context["latest_bar"] else average_entry
        snapshot_holdings = holdings if position and position_symbol == selected_symbol else 0.0
        record_snapshot(account, snapshot_holdings, price=snapshot_price or 0.0, now=now)
    return result

def _snapshot_recorder(account_id: str):
    """Write the Smart account's point to the shared snapshot store under its own mode."""
    from reporting import snapshot_store

    def record(account: dict, holdings: float, *, price: float, now: datetime) -> None:
        equity = float(account["equity"])
        cash = float(account.get("cash") or 0)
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
        result = run(submit=args.submit, broker=broker, record_snapshot=_snapshot_recorder(broker.account_id))
    except Exception as exc:
        LOG.error("Smart run failed: %s: %s", type(exc).__name__, exc)
        return 1
    print(json.dumps(result, sort_keys=True, default=str), flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
