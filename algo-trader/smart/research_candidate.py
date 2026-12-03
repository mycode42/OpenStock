"""Research-only evaluation of chart-marked Smart opportunities.

This module calls the same deterministic signal and target helpers as the
paper runner. It can compare against a partial available-history high, but
marks that result as research-only and never enables live H20 eligibility.
It never reads account state or creates orders.
"""

from __future__ import annotations

from datetime import datetime, time, timedelta, timezone
import math
from zoneinfo import ZoneInfo

from smart import pullback_candidate as candidate


ET = ZoneInfo("America/New_York")
VERSION = "smart-pullback-research-v2"
CHART_INTERVALS = {
    "1D": timedelta(minutes=5),
    "1W": timedelta(minutes=30),
    "1M": timedelta(hours=1),
}


def _stamp(value: object) -> datetime | None:
    try:
        parsed = datetime.fromisoformat(str(value).replace("Z", "+00:00"))
    except (TypeError, ValueError):
        return None
    if parsed.tzinfo is None or parsed.utcoffset() is None:
        return None
    return parsed.astimezone(timezone.utc)


def _chart_window(timestamp: datetime, chart_range: str) -> tuple[datetime, datetime]:
    local = timestamp.astimezone(ET)
    if chart_range in CHART_INTERVALS:
        return timestamp, timestamp + CHART_INTERVALS[chart_range]
    day_start = datetime.combine(local.date(), time(4, 0), tzinfo=ET)
    if chart_range == "3M":
        return day_start.astimezone(timezone.utc), datetime.combine(local.date(), time(20, 0), tzinfo=ET).astimezone(timezone.utc)
    # Alpaca's weekly chart point begins its week. Check that week's final
    # eligible session, matching the weekly point's close.
    week_start = local.date() - timedelta(days=local.weekday())
    start = datetime.combine(week_start, time(4, 0), tzinfo=ET)
    friday = week_start + timedelta(days=4)
    end = datetime.combine(friday, time(20, 0), tzinfo=ET)
    return start.astimezone(timezone.utc), end.astimezone(timezone.utc)


def _settings_snapshot() -> dict:
    return {
        "strategy_version": VERSION,
        "bar_timeframe": "5Min",
        "reference_sessions": candidate.REFERENCE_SESSIONS,
        "entry_drawdown_min_pct": round(candidate.ENTRY_DRAWDOWN_MIN * 100, 6),
        "entry_drawdown_max_pct": round(candidate.ENTRY_DRAWDOWN_MAX * 100, 6),
        "session_range_location_max_pct": candidate.SESSION_RANGE_LOCATION_MAX * 100,
        "sideways_trim_profit_pct": candidate.SIDEWAYS_PROFIT_PCT * 100,
        "sideways_trim_fraction_pct": candidate.SIDEWAYS_SELL_FRACTION * 100,
        "full_exit_profit_pct": candidate.FULL_EXIT_PROFIT_PCT * 100,
        "execution_slippage_bps": candidate.EXECUTION_SLIPPAGE_BPS,
        "add_drop_from_last_buy_pct": candidate.live_strategy_settings()["min_add_drop_from_last_buy_pct"],
    }


def evaluate_candidate(payload: dict) -> dict:
    """Evaluate one marked point against causal Smart 5-minute rules."""
    symbol = str(payload.get("symbol") or "").strip().upper()
    side = str(payload.get("side") or "").strip().lower()
    chart_range = str(payload.get("chart_range") or "").strip().upper()
    marked_at = _stamp(payload.get("timestamp"))
    chart_price = payload.get("price")
    try:
        chart_price = float(chart_price)
    except (TypeError, ValueError):
        chart_price = math.nan

    result = {
        "status": "unverified",
        "matches_signal": False,
        "reason": "Candidate data is incomplete.",
        "evaluated_bar_at": None,
        "chart_price": chart_price if math.isfinite(chart_price) else None,
        "parameters": _settings_snapshot(),
    }
    if symbol not in {"SPCX", "ANT"} or side not in {"buy", "sell"} or chart_range not in {"1D", "1W", "1M", "3M", "ALL"} or marked_at is None:
        result["reason"] = "Candidate symbol, side, chart range, or timestamp is invalid."
        return result

    window_start, window_end = _chart_window(marked_at, chart_range)
    now = datetime.now(timezone.utc)
    cutoff = min(window_end, now)
    intraday = []
    for bar in payload.get("intraday_bars", []):
        if not isinstance(bar, dict):
            continue
        started = _stamp(bar.get("t"))
        if started is None:
            continue
        local = started.astimezone(ET)
        if not (time(4, 0) <= local.time() < time(20, 0)):
            continue
        if started + timedelta(minutes=5) > cutoff or started >= window_end:
            continue
        values = (bar.get("h"), bar.get("l"), bar.get("c"))
        try:
            high, low, close = (float(value) for value in values)
        except (TypeError, ValueError):
            continue
        if not all(math.isfinite(value) and value > 0 for value in (high, low, close)) or low > high:
            continue
        intraday.append({"started": started, "local": local, "high": high, "low": low, "close": close})
    intraday.sort(key=lambda bar: bar["started"])
    selected_window_bars = [bar for bar in intraday if bar["started"] >= window_start]
    if not selected_window_bars:
        result["reason"] = "No completed Smart 5-minute bar was found in the selected chart interval."
        return result

    selected = selected_window_bars[-1]
    result["evaluated_bar_at"] = selected["started"].isoformat().replace("+00:00", "Z")
    result["evaluated_price"] = selected["close"]
    result["selected_bar_high"] = selected["high"]
    day_bars = [bar for bar in intraday if bar["local"].date() == selected["local"].date() and bar["started"] <= selected["started"]]
    session_low = min(bar["low"] for bar in day_bars)
    session_high = max(bar["high"] for bar in day_bars)
    result["session_range"] = {"low": session_low, "high": session_high}

    if side == "buy":
        daily_highs = []
        for bar in payload.get("daily_bars", []):
            if not isinstance(bar, dict):
                continue
            stamp = _stamp(bar.get("t"))
            try:
                high = float(bar.get("h"))
            except (TypeError, ValueError):
                continue
            if stamp and stamp.astimezone(ET).date() < selected["local"].date() and math.isfinite(high) and high > 0:
                daily_highs.append((stamp, high))
        daily_highs.sort(key=lambda row: row[0])
        available_sessions = len(daily_highs)
        reference_highs = [high for _, high in daily_highs[-candidate.REFERENCE_SESSIONS:]]
        reference_sessions_used = len(reference_highs)
        result["reference_sessions_available"] = available_sessions
        result["reference_sessions_used"] = reference_sessions_used
        result["reference_basis"] = "available_history_high" if available_sessions < candidate.REFERENCE_SESSIONS else "h20"
        result["live_eligible"] = available_sessions >= candidate.REFERENCE_SESSIONS
        if not reference_highs:
            result["reason"] = f"No completed sessions are available; Smart needs {candidate.REFERENCE_SESSIONS} for H20."
            return result
        anchor = max(reference_highs)
        result["reference_high"] = anchor
        drawdown = 1.0 - selected["close"] / anchor
        location = candidate.session_location(selected["close"], session_low, session_high)
        result["drawdown_pct"] = drawdown * 100
        result["session_location_pct"] = location * 100 if location is not None else None
        signal = candidate.entry_signal(
            price=selected["close"], anchor=anchor,
            session_low=session_low, session_high=session_high,
        )
        if signal is None:
            result["status"] = "not_matched"
            minimum = candidate.ENTRY_DRAWDOWN_MIN * 100
            maximum = candidate.ENTRY_DRAWDOWN_MAX * 100
            reference_label = "available-history high" if not result["live_eligible"] else "H20"
            if drawdown < candidate.ENTRY_DRAWDOWN_MIN or drawdown > candidate.ENTRY_DRAWDOWN_MAX:
                result["reason"] = f"Price is {drawdown * 100:.2f}% below the {reference_label}; the active band is {minimum:.2f}%–{maximum:.2f}%."
            elif location is not None and location > candidate.SESSION_RANGE_LOCATION_MAX:
                result["reason"] = f"Price is in the upper {100 - location * 100:.1f}% of the session range; Smart requires the lower half."
            else:
                result["reason"] = "The selected bar does not satisfy the active H20 pullback pattern."
            if not result["live_eligible"]:
                result["reason"] += f" Research comparison uses {reference_sessions_used} of {candidate.REFERENCE_SESSIONS} available sessions; live Smart still waits for a full H20."
            return result
        if not result["live_eligible"]:
            reason = (
                f"Matches the pullback band and lower-half session rule against the highest of {reference_sessions_used} available completed sessions. "
                f"Research comparison only; live Smart still requires {candidate.REFERENCE_SESSIONS} sessions for H20."
            )
        else:
            reason = "Matches the active H20 pullback band and lower-half session-range rule."
        result.update({
            "status": "matched",
            "matches_signal": True,
            "reason": reason,
            "confidence_pct": signal.confidence * 100,
        })
        return result

    try:
        average_entry = float(payload.get("average_entry_price"))
    except (TypeError, ValueError):
        average_entry = math.nan
    if not math.isfinite(average_entry) or average_entry <= 0:
        result["status"] = "needs_entry_reference"
        result["reason"] = "Enter an average entry price to check the active Smart sell targets."
        return result
    targets = candidate.target_prices(average_entry)
    allowance = 1 + candidate.EXECUTION_SLIPPAGE_BPS / 10_000
    full_exit = selected["high"] >= targets["full_exit"] * allowance
    trim = selected["high"] >= targets["sideways_trim"] * allowance
    result["average_entry_price"] = average_entry
    result["sell_targets"] = targets
    if full_exit:
        result.update({"status": "matched", "matches_signal": True, "reason": "Selected bar reaches the active full-exit target, including the existing execution allowance.", "sell_signal": "full_exit"})
    elif trim and not bool(payload.get("partial_trim_sold")):
        result.update({"status": "matched", "matches_signal": True, "reason": "Selected bar reaches the active 20% trim target, including the existing execution allowance.", "sell_signal": "sideways_trim"})
    elif trim:
        result["status"] = "not_matched"
        result["reason"] = "The trim target was reached, but this candidate marks the trim as already taken."
    else:
        result["status"] = "not_matched"
        result["reason"] = "Selected bar does not reach either active Smart sell target."
    return result
