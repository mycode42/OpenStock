"""Smart sleeve settings: fixed universe, paper account, and pullback strategy thresholds."""

from __future__ import annotations

from strategies.multi_factor.config import DEFAULT_CONFIG as MULTI_FACTOR

STRATEGY_ID = "smart"
LEGACY_STRATEGY_IDS = ("smart_pullback_candidate_v2",)
# The fixed universe. Smart trades only these names; there is no selector.
UNIVERSE = ("SPCX", "ANT")
PAPER_BASE_URL = "https://paper-api.alpaca.markets/v2"
DATA_BASE_URL = "https://data.alpaca.markets/v2"

# Factor definitions, lookbacks, and weights come from the multi-factor config, so they stay in step with it.
FACTOR_LOOKBACKS = dict(MULTI_FACTOR.momentum_lookbacks)
VOLATILITY_LOOKBACK = MULTI_FACTOR.volatility_lookback
REVERSAL_LOOKBACK = MULTI_FACTOR.reversal_lookback
LIQUIDITY_LOOKBACK = MULTI_FACTOR.liquidity_lookback
# Price and volume factors only: value and quality need fundamentals a new listing may not have.
PRICE_FACTORS = ("momentum_1m", "momentum_3m", "momentum_6m", "low_volatility", "short_reversal_5d", "price_volume_momentum")
# Weights come from multi-factor where it has one; short_reversal_5d has none there, so it gets a small fixed weight.
_FALLBACK_WEIGHTS = {"short_reversal_5d": 0.05}
FACTOR_WEIGHTS = {
    name: float(MULTI_FACTOR.factor_weights.get(name, _FALLBACK_WEIGHTS.get(name, 0.0)))
    for name in PRICE_FACTORS
}
FACTOR_WEIGHTS = {name: weight for name, weight in FACTOR_WEIGHTS.items() if weight > 0}

# A factor is scored against its own history: its percentile over the trailing window.
PERCENTILE_WINDOW = 252
MIN_PERCENTILE_OBSERVATIONS = 40
MIN_FACTORS_AVAILABLE = 2

# Kept for the legacy standalone factor-state helpers. The productive Smart
# runner uses pullback_candidate.py and does not use these enter/exit gates.
ENTER_SCORE = 0.60
EXIT_SCORE = 0.40

ORDER_BAND_BPS = 25
MAX_ORDER_NOTIONAL_USD = 100_000.0
# Calendar days of daily bars requested. Enough for the 6-month lookback plus the percentile window.
BAR_LOOKBACK_DAYS = 900
