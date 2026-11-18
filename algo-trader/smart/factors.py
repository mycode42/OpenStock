"""Price and volume factors for one name, each scored against its own history.

The formulas are the multi-factor ones, applied to a single symbol over time. A factor's value is
its percentile within the trailing window of its own past values, so it needs no peers.
"""

from __future__ import annotations

import math
import statistics

from smart import config


def _factor_values(closes: list[float], volumes: list[float], index: int) -> dict[str, float]:
    """Every factor that can be computed from data up to and including bar `index`."""
    values: dict[str, float] = {}
    for name, lookback in config.FACTOR_LOOKBACKS.items():
        if index >= lookback:
            values[name] = closes[index] / closes[index - lookback] - 1
    if index >= config.VOLATILITY_LOOKBACK:
        returns = [closes[j] / closes[j - 1] - 1 for j in range(index - config.VOLATILITY_LOOKBACK + 1, index + 1)]
        volatility = statistics.pstdev(returns)
        if math.isfinite(volatility):
            values["low_volatility"] = -volatility
    if index >= config.REVERSAL_LOOKBACK:
        values["short_reversal_5d"] = -(closes[index] / closes[index - config.REVERSAL_LOOKBACK] - 1)
    lookback = config.LIQUIDITY_LOOKBACK
    if index >= lookback:
        window = volumes[index - lookback:index + 1]
        typical = statistics.median(window[:-1])
        if all(volume > 0 for volume in window) and typical > 0:
            # Each day's return is weighted by its volume against the typical day, clamped as in multi-factor.
            values["price_volume_momentum"] = sum(
                (closes[j] / closes[j - 1] - 1) * min(4.0, max(0.25, volumes[j] / typical))
                for j in range(index - lookback + 1, index + 1)
            )
    return values


def factor_history(closes: list[float], volumes: list[float]) -> dict[str, list[float]]:
    """Each factor's value at every bar where it is defined, oldest first."""
    history: dict[str, list[float]] = {name: [] for name in config.PRICE_FACTORS}
    for index in range(len(closes)):
        for name, value in _factor_values(closes, volumes, index).items():
            history[name].append(value)
    return history


def percentile_of_latest(values: list[float]) -> float | None:
    """Percentile of the latest value within the trailing window of its own history, or None if too short."""
    window = values[-config.PERCENTILE_WINDOW:]
    if len(window) < config.MIN_PERCENTILE_OBSERVATIONS:
        return None
    latest = window[-1]
    # Values that agree to rounding are ties, so float noise cannot move a name's rank.
    at_or_below = sum(1 for value in window if value <= latest or math.isclose(value, latest, rel_tol=1e-9, abs_tol=1e-12))
    return at_or_below / len(window)


def score(closes: list[float], volumes: list[float]) -> dict:
    """Weighted composite of the available factor percentiles, from 0 (weak) to 1 (strong)."""
    history = factor_history(closes, volumes)
    percentiles = {}
    for name in config.FACTOR_WEIGHTS:
        value = percentile_of_latest(history.get(name, []))
        if value is not None:
            percentiles[name] = value
    if len(percentiles) < config.MIN_FACTORS_AVAILABLE:
        return {"composite": None, "percentiles": percentiles, "reason": "not enough factor history"}
    total_weight = sum(config.FACTOR_WEIGHTS[name] for name in percentiles)
    composite = sum(config.FACTOR_WEIGHTS[name] * value for name, value in percentiles.items()) / total_weight
    return {"composite": composite, "percentiles": percentiles, "reason": None}
