"""Smart candidate rules for confidence-sized, long-only SPCX pullbacks.

The same deterministic signal and sizing functions are used by the paper runner
and by the historical replay. The optional post-win throttle remains a research
comparison only; the active candidate leaves it disabled.
"""

from __future__ import annotations

from dataclasses import dataclass
import json
import math
import os
from pathlib import Path


STRATEGY_ID = "smart"
REFERENCE_SESSIONS = 20

# The user's illustrative $125 and $110 levels are expressed against an H20 of
# $134, so the rules continue to scale as the stock's price changes.
ENTRY_DRAWDOWN_MIN = 1.0 - 125.0 / 134.0
CONFIDENCE_FULL_DRAWDOWN = 1.0 - 110.0 / 134.0
ENTRY_DRAWDOWN_MAX = 0.2661  # user-approved deeper Smart H20 entry ceiling
MIN_CYCLE_DEPLOYMENT = 0.30   # $30k of $100k free cash at the $125 example
MAX_CYCLE_DEPLOYMENT = 0.90   # preserve 10% cash; $90k of $100k at the $110 example

MIN_ADD_DROP_FROM_LAST_BUY = 0.02
DEFAULT_STRATEGY_SETTINGS = {"min_add_drop_from_last_buy_pct": MIN_ADD_DROP_FROM_LAST_BUY * 100}
SESSION_RANGE_LOCATION_MAX = 0.50

SIDEWAYS_PROFIT_PCT = 0.01
SIDEWAYS_SELL_FRACTION = 0.20
FULL_EXIT_PROFIT_PCT = 0.05

MAX_ORDER_NOTIONAL_USD = 100_000.0
EXECUTION_SLIPPAGE_BPS = 25
MAX_QUOTE_SPREAD_PCT = 1.0

# Keep the standard confidence-based sizing after winning cycles. These values
# remain available only for research comparisons until evidence supports one.
POST_WIN_CAUTION_ENABLED = False
POST_WIN_MIN_SIZE_FRACTION = 0.50
POST_WIN_DROP_TO_FULL_SIZE = 0.10
POST_WIN_SESSIONS_TO_FULL_SIZE = 4


def live_strategy_settings(path: Path | str | None = None) -> dict:
    """Read the narrowly scoped live add threshold, failing closed on bad config."""
    if path is None:
        configured = os.environ.get("SMART_STRATEGY_SETTINGS_PATH")
        if configured:
            path = Path(configured)
        else:
            from runtime.paths import DATA_DIR

            path = DATA_DIR / "smart" / "strategy-settings.json"
    try:
        value = json.loads(Path(path).read_text(encoding="utf-8"))
    except FileNotFoundError:
        return dict(DEFAULT_STRATEGY_SETTINGS)
    except (OSError, json.JSONDecodeError) as exc:
        raise RuntimeError("Smart strategy settings are unreadable; refusing to evaluate an add") from exc
    if not isinstance(value, dict) or value.get("version") != 1:
        raise RuntimeError("Smart add setting is invalid; refusing to evaluate an add")
    drop = value.get("min_add_drop_from_last_buy_pct")
    if isinstance(drop, bool) or not isinstance(drop, (int, float)) or not math.isfinite(drop) or not 0.1 <= drop <= 2.0:
        raise RuntimeError("Smart add setting is invalid; refusing to evaluate an add")
    return {"min_add_drop_from_last_buy_pct": float(drop)}


@dataclass(frozen=True)
class EntrySignal:
    """A causal 5-minute entry signal, before next-bar execution."""

    reference_high: float
    signal_close: float
    drawdown: float
    confidence: float
    session_location: float


def reference_high(previous_session_highs: list[float]) -> float | None:
    """Highest high of the previous 20 completed sessions, excluding today."""
    if len(previous_session_highs) < REFERENCE_SESSIONS:
        return None
    values = previous_session_highs[-REFERENCE_SESSIONS:]
    if any(not math.isfinite(value) or value <= 0 for value in values):
        return None
    return max(values)


def session_location(price: float, session_low: float, session_high: float) -> float | None:
    """Price location in the completed session range, from zero at the low to one at the high."""
    if not all(math.isfinite(value) for value in (price, session_low, session_high)):
        return None
    if session_high < session_low or session_high <= 0 or price <= 0:
        return None
    if session_high == session_low:
        return 0.5
    return min(1.0, max(0.0, (price - session_low) / (session_high - session_low)))


def pullback_confidence(drawdown: float) -> float | None:
    """Map H20 drawdown to a confidence level from 50% at $125 to 100% at $110."""
    if not math.isfinite(drawdown) or drawdown < ENTRY_DRAWDOWN_MIN or drawdown > ENTRY_DRAWDOWN_MAX:
        return None
    span = CONFIDENCE_FULL_DRAWDOWN - ENTRY_DRAWDOWN_MIN
    if span <= 0:
        return 1.0
    return min(1.0, max(0.5, 0.5 + 0.5 * (drawdown - ENTRY_DRAWDOWN_MIN) / span))


def target_deployment_fraction(drawdown: float, composite: float | None = None) -> float:
    """Desired cost-basis deployment as a fraction of cycle-start free cash.

    The pullback confidence maps 50% to 30% of free cash and 100% to 90%.
    Smart's multi-factor composite is a small, non-vetoing +/-10% multiplier;
    a missing score is neutral. The result always preserves the 10% reserve.
    """
    confidence = pullback_confidence(drawdown)
    if confidence is None:
        return 0.0
    base = MIN_CYCLE_DEPLOYMENT + (MAX_CYCLE_DEPLOYMENT - MIN_CYCLE_DEPLOYMENT) * (confidence - 0.5) / 0.5
    factor = 0.5 if composite is None or not math.isfinite(composite) else min(1.0, max(0.0, composite))
    # Keep the user's $125 and $110 anchors exact; the Smart score adjusts only
    # intermediate-confidence sizing, where there is room to tilt either way.
    tilt_shape = 16.0 * (confidence - 0.5) * (1.0 - confidence)
    multiplier = 1.0 + 0.2 * (factor - 0.5) * tilt_shape
    return min(MAX_CYCLE_DEPLOYMENT, max(0.0, base * multiplier))


def post_win_size_multiplier(
    *,
    minimum_fraction: float = POST_WIN_MIN_SIZE_FRACTION,
    drawdown_from_peak: float,
    drop_to_full_size: float = POST_WIN_DROP_TO_FULL_SIZE,
    sessions_since_trigger: int,
    sessions_to_full_size: int = POST_WIN_SESSIONS_TO_FULL_SIZE,
) -> float:
    """Scale post-streak buys from a floor toward full size without blocking.

    Progress is driven by whichever happens sooner: a larger correction from
    the post-win peak or more completed U.S. sessions since the streak.
    """
    if not 0 < minimum_fraction <= 1:
        raise ValueError("minimum_fraction must be in (0, 1]")
    if not 0 < drop_to_full_size <= 1 or sessions_to_full_size <= 0:
        raise ValueError("drop and session thresholds must be positive")
    if not math.isfinite(drawdown_from_peak):
        raise ValueError("drawdown_from_peak must be finite")
    drop_progress = min(1.0, max(0.0, drawdown_from_peak / drop_to_full_size))
    time_progress = min(1.0, max(0.0, sessions_since_trigger / sessions_to_full_size))
    return minimum_fraction + (1.0 - minimum_fraction) * max(drop_progress, time_progress)


def entry_signal(
    *,
    price: float,
    anchor: float,
    session_low: float,
    session_high: float,
) -> EntrySignal | None:
    """Return a buy signal in the confidence range and lower half of session range."""
    if not all(math.isfinite(value) and value > 0 for value in (price, anchor)):
        return None
    drawdown = 1.0 - price / anchor
    confidence = pullback_confidence(drawdown)
    location = session_location(price, session_low, session_high)
    if confidence is None or location is None or location > SESSION_RANGE_LOCATION_MAX:
        return None
    return EntrySignal(
        reference_high=anchor,
        signal_close=price,
        drawdown=drawdown,
        confidence=confidence,
        session_location=location,
    )


def target_prices(average_entry: float) -> dict[str, float]:
    """Profit-taking levels for the whole position."""
    if not math.isfinite(average_entry) or average_entry <= 0:
        raise ValueError("average_entry must be a positive finite number")
    return {
        "sideways_trim": average_entry * (1.0 + SIDEWAYS_PROFIT_PCT),
        "full_exit": average_entry * (1.0 + FULL_EXIT_PROFIT_PCT),
    }


def add_is_eligible(*, current_price: float, last_buy_price: float,
                    sessions_since_trade: int | None = None,
                    minimum_drop_pct: float | None = None) -> bool:
    """Allow an add once price reaches the configured drop from its last fill.

    ``sessions_since_trade`` is accepted for old research callers, but no longer
    gates the active Smart candidate.
    """
    if not all(math.isfinite(value) and value > 0 for value in (current_price, last_buy_price)):
        return False
    configured_drop = live_strategy_settings()["min_add_drop_from_last_buy_pct"] if minimum_drop_pct is None else minimum_drop_pct
    if isinstance(configured_drop, bool) or not isinstance(configured_drop, (int, float)) or not math.isfinite(configured_drop) or not 0.1 <= configured_drop <= 2.0:
        raise ValueError("minimum_drop_pct must be between 0.1 and 2.0")
    minimum_drop = configured_drop / 100.0
    return current_price <= last_buy_price * (1.0 - minimum_drop)
