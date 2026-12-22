"""Strategy-family registry and default rule profiles."""

from __future__ import annotations

import inspect
from functools import lru_cache
import json
import logging
import os
from copy import deepcopy
from pathlib import Path
from dataclasses import replace

from strategies import mean_reversion, momentum, trend_following
from strategies.catalog import STRATEGY_CATALOG, STRATEGY_IDS, canonical_strategy_id
from strategies.mean_reversion import swing as swing_mean_reversion
from strategies.momentum import swing as swing_momentum
from strategies.trend_following import swing as swing_trend_following
from strategies.llm_driven.config import LLMStrategyConfig
from strategies.multi_factor.config import DEFAULT_CONFIG as MULTI_FACTOR_DEFAULT_CONFIG
from strategies.retired_profile_keys import drop_retired_mean_reversion_keys, drop_retired_profile_keys
from strategies.mean_reversion.swing import SwingMeanReversionConfig
from strategies.momentum.swing import SwingMomentumConfig
from strategies.trend_following.swing import SwingTrendConfig
from portfolio.config import get_algo_runtime_settings


RULE_MODULES = {
    # Keep the old names available to the legacy per-symbol/day evaluator.
    "mean_reversion": mean_reversion,
    "trend_following": trend_following,
    "momentum": momentum,
    "intraday_mean_reversion": mean_reversion,
    "swing_trend_following": trend_following,
    "swing_momentum": momentum,
    "swing_mean_reversion": swing_mean_reversion,
    "weekly_momentum": momentum,
    "weekly_mean_reversion": mean_reversion,
}
ALGO_RULE_MODULES = {
    "swing_trend_following": swing_trend_following,
    "swing_mean_reversion": swing_mean_reversion,
    "intraday_trend_following": trend_following,
    "intraday_momentum": momentum,
    "weekly_trend_following": trend_following,
    "weekly_momentum": momentum,
}
# Enable the LLM-signal strategy in Algo mode. The config class itself remains
# disabled by default for standalone use.
LLM_DEFAULT_CONFIG = LLMStrategyConfig(enabled=True).to_dict()
SWING_MEAN_REVERSION_DEFAULT_CONFIG = SwingMeanReversionConfig().to_dict()
# Intraday and weekly strategies use swing's direction_mode. The signal functions take two flags, so
# the mode is translated just before a call. Legacy profiles that carry the flags are still accepted.
DIRECTION_MODES = frozenset({"both", "long_only", "short_only"})


def direction_flags(values: dict) -> dict:
    """Return values with direction_mode turned into allow_long and allow_short."""
    if "direction_mode" not in values and "allow_long" not in values and "allow_short" not in values:
        return values
    rest = {key: value for key, value in values.items() if key not in ("direction_mode", "allow_long", "allow_short")}
    if "direction_mode" in values:
        mode = values["direction_mode"]
        if mode not in DIRECTION_MODES:
            raise ValueError(f"direction_mode must be both, long_only, or short_only, not {mode!r}")
    else:
        mode = ("both" if values.get("allow_long", True) and values.get("allow_short", True)
                else "long_only" if values.get("allow_long", True) else "short_only" if values.get("allow_short", False) else None)
    return {**rest, "allow_long": mode in ("both", "long_only"), "allow_short": mode in ("both", "short_only")}


DAY_DEFAULT_PARAMETERS = {
    "trend_following": {"fast_period": 9, "slow_period": 21, "allow_long": True, "allow_short": True},
    "momentum": {"lookback": 12, "minimum_return": 0.015, "minimum_volume_ratio": 1.2, "allow_long": True, "allow_short": True},
}

ALGO_DEFAULT_PARAMETERS = {
    "swing_trend_following": SwingTrendConfig().to_dict(),
    "swing_momentum": SwingMomentumConfig().to_dict(),
    "intraday_mean_reversion": {
        "direction_mode": "long_only",
        "max_reference_slope_pct": 0.005,
        "regime_filter": "none",
        "efficiency_ratio_period": 20,
        "efficiency_ratio_max": 0.35,
        "adx_period": 14,
        "adx_max": 20.0,
        "minimum_dip_pct": 0.014,
        "minimum_bounce_pct": 0.002,
        "minimum_volume_ratio": 1.3,
        "higher_low_bars": 1,
        "minimum_rip_pct": 0.014,
        "minimum_fade_pct": 0.002,
        "lower_high_bars": 1,
    },
    "swing_multi_factor": MULTI_FACTOR_DEFAULT_CONFIG.to_dict(),
    "swing_llm_driven": LLM_DEFAULT_CONFIG,
    "swing_mean_reversion": SWING_MEAN_REVERSION_DEFAULT_CONFIG,
    "intraday_trend_following": {"enabled": True, "fast_period": 9, "slow_period": 21, "direction_mode": "long_only"},
    "intraday_momentum": {"enabled": True, "lookback": 12, "minimum_return": 0.015, "minimum_volume_ratio": 1.2, "direction_mode": "long_only"},
}
# Weekly tier: the three families on hourly bars (7 per session). Lookbacks are
# 10-20 sessions (70-140 hourly bars); holds are 3-10 sessions.
ALGO_DEFAULT_PARAMETERS["weekly_trend_following"] = {
    "enabled": True, "fast_period": 35, "slow_period": 140,
    "direction_mode": "long_only", "maximum_holding_sessions": 10,
}
ALGO_DEFAULT_PARAMETERS["weekly_momentum"] = {
    "enabled": True, "lookback": 70, "minimum_return": 0.03, "minimum_volume_ratio": 1.2,
    # Long only since 2026-11-10: over 2020-2026 the shorts lost in every regime (about -$20k), longs made +$3k.
    "direction_mode": "long_only", "maximum_holding_sessions": 10,
    # Sessions a position is held before a momentum-reversal exit may close it. Set to 3 on 2026-11-10 after the
    # replay: 3 sessions turned weekly momentum from -$20.0k to +$3.3k over 2020-2026. Stops still apply from entry.
    "minimum_hold_sessions": 3,
}
ALGO_DEFAULT_PARAMETERS["weekly_mean_reversion"] = {
    **deepcopy(ALGO_DEFAULT_PARAMETERS["intraday_mean_reversion"]),
    "enabled": True, "reference_bars": 70, "slope_lookback_bars": 35,
    "max_reference_slope_pct": 0.02, "minimum_dip_pct": 0.03, "minimum_rip_pct": 0.03,
    "minimum_bounce_pct": 0.003, "minimum_fade_pct": 0.003, "maximum_holding_sessions": 10,
}
BASE_ALGO_DEFAULT_PARAMETERS = deepcopy(ALGO_DEFAULT_PARAMETERS)
REGIME_PARAMETER_PROFILES: dict[str, dict[str, dict]] = {}
ACTIVE_PROFILE_METADATA: dict = {}

_registered_strategy_ids = set(ALGO_DEFAULT_PARAMETERS)
if _registered_strategy_ids != STRATEGY_IDS:
    missing = sorted(_registered_strategy_ids - STRATEGY_IDS)
    unconfigured = sorted(STRATEGY_IDS - _registered_strategy_ids)
    raise RuntimeError(
        f"Strategy catalog and parameter registry differ: missing={missing}, unconfigured={unconfigured}"
    )

PARAMETER_KEYS = {
    "swing_trend_following": set(SwingTrendConfig.__dataclass_fields__),
    "swing_momentum": set(SwingMomentumConfig.__dataclass_fields__),
    "intraday_mean_reversion": {
        "direction_mode", "allow_long", "allow_short", "max_reference_slope_pct", "regime_filter",
        "efficiency_ratio_period", "efficiency_ratio_max", "adx_period", "adx_max",
        "minimum_dip_pct", "minimum_bounce_pct", "minimum_volume_ratio", "higher_low_bars",
        "minimum_rip_pct", "minimum_fade_pct", "lower_high_bars",
    },
    "swing_multi_factor": set(MULTI_FACTOR_DEFAULT_CONFIG.to_dict()),
    # Weekly: the same rule parameters on hourly bars, plus the session-based holding limit.

    "swing_llm_driven": set(LLM_DEFAULT_CONFIG),
    "swing_mean_reversion": set(SWING_MEAN_REVERSION_DEFAULT_CONFIG),
    "intraday_trend_following": {
        "enabled", "fast_period", "slow_period", "confirmation_bars", "minimum_slope_pct", "direction_mode", "allow_long", "allow_short",
    },
    "intraday_momentum": {
        "enabled", "lookback", "minimum_return", "minimum_volume_ratio", "max_extension_pct",
        "minimum_short_return", "minimum_short_volume_ratio", "direction_mode", "allow_long", "allow_short",
    },
}
for _weekly in ("weekly_trend_following", "weekly_momentum", "weekly_mean_reversion"):
    PARAMETER_KEYS[_weekly] = set(ALGO_DEFAULT_PARAMETERS[_weekly])


SHORT_GATE_KEYS = {
    "min_strength": (0.0, 1.0),
    "min_ret_70": (-1.0, 0.0),
    "min_stretch_70": (0.0, 1.0),
}


def validate_short_entry_gates(strategy: str, gates) -> dict:
    """Conditions a short entry must meet at its signal bar. Each gate is off when absent.

    min_strength: the signal's strength must be at least this.
    min_ret_70: the 70-bar return must be at or below this (a negative number: a real decline before shorting).
    min_stretch_70: the close must be at least this far above its 70-bar average (fading a rally).
    allowed_regimes: the short is taken only in these regimes.
    """
    if not isinstance(gates, dict):
        raise ValueError(f"{strategy} short_entry_gates must be an object")
    unknown = set(gates) - set(SHORT_GATE_KEYS) - {"allowed_regimes"}
    if unknown:
        raise ValueError(f"{strategy} short_entry_gates has unsupported key(s): {', '.join(sorted(unknown))}")
    out: dict = {}
    for key, (low, high) in SHORT_GATE_KEYS.items():
        if key in gates:
            value = gates[key]
            if isinstance(value, bool) or not isinstance(value, (int, float)) or not low <= value <= high:
                raise ValueError(f"{strategy} short_entry_gates.{key} must be between {low} and {high}")
            out[key] = float(value)
    if "allowed_regimes" in gates:
        regimes = gates["allowed_regimes"]
        if not isinstance(regimes, list) or not all(isinstance(item, str) for item in regimes):
            raise ValueError(f"{strategy} short_entry_gates.allowed_regimes must be a list of regime names")
        out["allowed_regimes"] = sorted(set(regimes))
    return out


def validate_parameter_profile(profile: dict) -> dict:
    """Validate research-only signal parameters; portfolio risk stays fixed."""
    if not isinstance(profile, dict):
        raise ValueError("Strategy profile must be a JSON object")
    normalized = {}
    gate_settings: dict[str, dict] = {}
    for supplied_strategy, values in profile.items():
        # Old profiles carried confirmation overlay knobs. Ignore that retired
        # section while preserving the strategy parameters beside it.
        if supplied_strategy == "satellite_overlay":
            if not isinstance(values, dict):
                raise ValueError("satellite_overlay must be an object")
            continue
        strategy = canonical_strategy_id(supplied_strategy)
        if strategy in normalized:
            raise ValueError(f"Profile contains both legacy and canonical IDs for {strategy}")
        if strategy not in PARAMETER_KEYS or not isinstance(values, dict):
            raise ValueError(f"Unknown or malformed strategy profile: {supplied_strategy}")
        values = dict(values)
        if "short_entry_gates" in values:
            gate_settings[strategy] = validate_short_entry_gates(strategy, values.pop("short_entry_gates"))
        values = drop_retired_profile_keys(strategy, values)
        values = drop_retired_mean_reversion_keys(strategy, values)
        unknown = set(values) - PARAMETER_KEYS[strategy]
        if unknown:
            raise ValueError(f"Unsupported {strategy} parameter(s): {', '.join(sorted(unknown))}")
        if strategy == "swing_multi_factor":
            from strategies.multi_factor.config import MultiFactorConfig
            normalized[strategy] = MultiFactorConfig.from_dict(values).to_dict()
            continue
        if strategy == "swing_llm_driven":
            normalized[strategy] = LLMStrategyConfig.from_dict(values).to_dict()
            continue
        if strategy == "swing_mean_reversion":
            normalized[strategy] = SwingMeanReversionConfig.from_dict(values).to_dict()
            continue
        if strategy == "swing_trend_following":
            normalized[strategy] = SwingTrendConfig.from_dict(values).to_dict()
            continue
        if strategy == "swing_momentum":
            normalized[strategy] = SwingMomentumConfig.from_dict(values).to_dict()
            continue
        normalized[strategy] = dict(values)

    def number(strategy: str, key: str, default: float, low: float, high: float, *, integer: bool = False):
        value = normalized.get(strategy, {}).get(key, default)
        if isinstance(value, bool) or not isinstance(value, (int, float)):
            raise ValueError(f"{strategy} {key} must be numeric")
        if integer and not isinstance(value, int):
            raise ValueError(f"{strategy} {key} must be an integer")
        if not low <= value <= high:
            raise ValueError(f"{strategy} {key} must be between {low} and {high}")
        return value

    number("intraday_trend_following", "fast_period", 9, 1, 200, integer=True)
    number("intraday_trend_following", "slow_period", 21, 1, 200, integer=True)
    if normalized.get("intraday_trend_following", {}).get("fast_period", 9) >= normalized.get("intraday_trend_following", {}).get("slow_period", 21):
        raise ValueError("intraday_trend fast_period must be less than slow_period")
    number("intraday_trend_following", "confirmation_bars", 1, 1, 10, integer=True)
    number("intraday_trend_following", "minimum_slope_pct", 0, 0, 0.1)
    number("intraday_momentum", "lookback", 12, 1, 200, integer=True)
    number("intraday_momentum", "minimum_return", 0.015, 0, 1)
    number("intraday_momentum", "minimum_volume_ratio", 1.2, 0.1, 20)
    number("intraday_momentum", "max_extension_pct", 0, 0, 1)
    number("intraday_momentum", "minimum_short_return", normalized.get("intraday_momentum", {}).get("minimum_return", 0.015), 0, 1)
    number("intraday_momentum", "minimum_short_volume_ratio", normalized.get("intraday_momentum", {}).get("minimum_volume_ratio", 1.2), 0.1, 20)
    for key in ("allow_long", "allow_short"):
        for strategy in ("intraday_trend_following", "intraday_momentum"):
            if key in normalized.get(strategy, {}) and not isinstance(normalized[strategy][key], bool):
                raise ValueError(f"{strategy} {key} must be a boolean")
    number("intraday_mean_reversion", "max_reference_slope_pct", 0.005, 0.0005, 0.05)
    number("intraday_mean_reversion", "minimum_dip_pct", 0, 0, 0.5)
    number("intraday_mean_reversion", "minimum_volume_ratio", 1.2, 0, 20)
    number("intraday_mean_reversion", "minimum_bounce_pct", 0.001, 0, 0.1)
    number("intraday_mean_reversion", "higher_low_bars", 1, 0, 10, integer=True)
    number("intraday_mean_reversion", "minimum_rip_pct", normalized.get("intraday_mean_reversion", {}).get("minimum_dip_pct", 0), 0, 0.5)
    number("intraday_mean_reversion", "minimum_fade_pct", normalized.get("intraday_mean_reversion", {}).get("minimum_bounce_pct", 0.001), 0, 0.1)
    number("intraday_mean_reversion", "lower_high_bars", normalized.get("intraday_mean_reversion", {}).get("higher_low_bars", 1), 0, 10, integer=True)
    for key in ("allow_long", "allow_short"):
        if key in normalized.get("intraday_mean_reversion", {}) and not isinstance(normalized["intraday_mean_reversion"][key], bool):
            raise ValueError(f"mean_reversion {key} must be a boolean")
    for strategy in ("intraday_mean_reversion", "intraday_trend_following", "intraday_momentum", "weekly_mean_reversion", "weekly_trend_following", "weekly_momentum"):
        if "direction_mode" in normalized.get(strategy, {}) and normalized[strategy]["direction_mode"] not in DIRECTION_MODES:
            raise ValueError(f"{strategy} direction_mode must be both, long_only, or short_only")
    mean_reversion_values = normalized.get("intraday_mean_reversion", {})
    if mean_reversion_values.get("regime_filter", "none") not in {"none", "er", "adx", "combined"}:
        raise ValueError("mean_reversion regime_filter must be none, er, adx, or combined")
    number("intraday_mean_reversion", "efficiency_ratio_period", 20, 5, 100, integer=True)
    number("intraday_mean_reversion", "efficiency_ratio_max", 0.35, 0.05, 0.8)
    number("intraday_mean_reversion", "adx_period", 14, 5, 50, integer=True)
    number("intraday_mean_reversion", "adx_max", 20, 5, 50)
    number("intraday_mean_reversion", "volatility_lookback", 20, 5, 100, integer=True)
    number("intraday_mean_reversion", "high_volatility_ratio", 1.25, 1.0, 3.0)
    for strategy, gates in gate_settings.items():
        if gates:
            normalized[strategy]["short_entry_gates"] = gates
    return normalized


LOG = logging.getLogger(__name__)
_DROPPED_PROFILE_KEYS_LOGGED: set[tuple[str, str]] = set()
_SIGNAL_RESERVED_ARGUMENTS = {"ticker", "bars", "position_qty"}


@lru_cache(maxsize=None)
def _signature_names(func) -> tuple[bool, frozenset]:
    """Whether a signal function takes **kwargs, and the keyword names it accepts. Computed once per function."""
    parameters = list(inspect.signature(func).parameters.values())
    if any(param.kind is inspect.Parameter.VAR_KEYWORD for param in parameters):
        return True, frozenset()
    names = {
        param.name for param in parameters
        if param.kind in {inspect.Parameter.POSITIONAL_OR_KEYWORD, inspect.Parameter.KEYWORD_ONLY}
    } - _SIGNAL_RESERVED_ARGUMENTS
    return False, frozenset(names)


def _accepted_signal_kwargs(func, values: dict, strategy: str) -> dict:
    """Keep only the profile keys that a signal function accepts as keywords.

    A promoted profile may carry a key that the signal function does not take.
    Such keys are dropped, and each is logged once per scan (the dedupe set is
    cleared by refresh_active_parameter_profile, which runs at scan start).
    """
    accepts_any, accepted_names = _signature_names(func)
    if accepts_any:
        return dict(values)
    accepted = {key: value for key, value in values.items() if key in accepted_names}
    for key in sorted(set(values) - set(accepted)):
        marker = (strategy, key)
        if marker not in _DROPPED_PROFILE_KEYS_LOGGED:
            _DROPPED_PROFILE_KEYS_LOGGED.add(marker)
            LOG.warning("Ignoring profile parameter %s for %s; the signal function does not accept it", key, strategy)
    return accepted


def refresh_active_parameter_profile() -> dict:
    """Reload promoted parameter manifests into the shared registry."""
    from portfolio.profile_store import effective_profile_metadata

    _DROPPED_PROFILE_KEYS_LOGGED.clear()
    metadata = effective_profile_metadata()
    # Promoted profiles created before the ID cleanup remain usable.
    for section in ("parameters", "regime_profiles", "profile_ids"):
        values = metadata.get(section)
        if not isinstance(values, dict):
            continue
        normalized_values = {}
        for key, value in values.items():
            if section == "profile_ids" and ":" in key:
                strategy, regime = key.split(":", 1)
                normalized_key = f"{canonical_strategy_id(strategy)}:{regime}"
            else:
                normalized_key = canonical_strategy_id(key)
            if normalized_key in normalized_values and normalized_values[normalized_key] != value:
                raise ValueError(f"Conflicting legacy and canonical profile data for {normalized_key}")
            normalized_values[normalized_key] = value
        metadata[section] = normalized_values
    effective = deepcopy(BASE_ALGO_DEFAULT_PARAMETERS)
    # The position target is the settings file's value, the same one the live sizing and the lab's apply use.
    from portfolio.config import get_algo_configuration

    settings_strategies = get_algo_configuration().get("strategies", {})
    # Keys the settings file owns: sizing/risk values, swing filters, and weekly/intraday signal values the lab can apply.
    settings_owned = (
        "max_position_pct", "risk_multiplier", "hard_stop_pct", "trailing_stop_pct", "trailing_activation_pct",
        "slope_mode", "regime_filter", "efficiency_ratio_max", "max_reference_slope_pct", "slope_volatility_multiple",
        "fast_period", "slow_period", "lookback", "minimum_return", "minimum_volume_ratio",
        "reference_bars", "minimum_dip_pct", "minimum_bounce_pct", "minimum_rip_pct", "minimum_fade_pct",
        "slope_lookback_bars", "higher_low_bars", "lower_high_bars",
    )
    integer_keys = {
        "fast_period", "slow_period", "lookback", "reference_bars", "slope_lookback_bars",
        "higher_low_bars", "lower_high_bars",
    }
    for strategy, values in effective.items():
        block = settings_strategies.get(strategy) or {}
        for key in settings_owned:
            if key not in values or key not in block:
                continue
            value = block[key]
            if isinstance(value, bool):
                continue
            if key in integer_keys and isinstance(value, (int, float)) and not isinstance(value, bool):
                values[key] = int(value)
            elif isinstance(value, (int, float)) and key != "slope_mode" and key != "regime_filter":
                values[key] = float(value)
            elif isinstance(value, str) and key in ("slope_mode", "regime_filter"):
                values[key] = value
    for strategy, values in (metadata.get("parameters") or {}).items():
        if strategy not in effective:
            continue
        merged = {**effective[strategy], **values}
        effective[strategy] = validate_parameter_profile({strategy: merged})[strategy]

    regimes: dict[str, dict[str, dict]] = {}
    for strategy, by_regime in (metadata.get("regime_profiles") or {}).items():
        if strategy not in effective:
            continue
        for regime, values in by_regime.items():
            merged = {**effective[strategy], **values}
            regimes.setdefault(strategy, {})[regime] = validate_parameter_profile({strategy: merged})[strategy]

    # A lab test run applies its chosen profile on top of the live values. The file is read for this process only.
    overrides_path = os.environ.get("ALGO_LAB_PARAMETER_OVERRIDES")
    if overrides_path:
        for strategy, values in json.loads(Path(overrides_path).read_text(encoding="utf-8")).items():
            if strategy in effective and isinstance(values, dict):
                merged = {**effective[strategy], **values}
                effective[strategy] = validate_parameter_profile({strategy: merged})[strategy]

    ALGO_DEFAULT_PARAMETERS.clear()
    ALGO_DEFAULT_PARAMETERS.update(effective)
    REGIME_PARAMETER_PROFILES.clear()
    REGIME_PARAMETER_PROFILES.update(regimes)
    ACTIVE_PROFILE_METADATA.clear()
    ACTIVE_PROFILE_METADATA.update(metadata)
    return metadata


def parameters_for_regime(strategy: str, regime: str | None = None) -> dict:
    """Return the effective strategy parameters for the detected regime."""
    strategy = canonical_strategy_id(strategy)
    base = deepcopy(ALGO_DEFAULT_PARAMETERS[strategy])
    selected = (REGIME_PARAMETER_PROFILES.get(strategy) or {}).get(str(regime or ""))
    return {**base, **(selected or {})}


def profile_id_for_regime(strategy: str, regime: str | None = None) -> str:
    strategy = canonical_strategy_id(strategy)
    metadata = ACTIVE_PROFILE_METADATA
    ids = metadata.get("profile_ids") or {}
    regime_key = f"{strategy}:{regime}" if regime else ""
    return str(ids.get(regime_key) or ids.get(strategy) or "base")


refresh_active_parameter_profile()


def evaluate(
    name: str, mode: str, ticker: str, bars: list[dict], position_qty: float = 0,
    parameters: dict | None = None,
    *, runtime_enabled_override: bool | None = None,
):
    """Call a strategy module with defaults matched to its bar interval."""
    if mode == "algo":
        name = canonical_strategy_id(name)
    if mode == "algo" and name == "swing_momentum":
        # Momentum is cross-sectional and must be ranked once per universe.
        return None
    if mode == "algo" and name == "intraday_mean_reversion":
        values = {**ALGO_DEFAULT_PARAMETERS[name], **(parameters or {})}
        signal_keys = {
            "window", "band_width", "entry_rsi", "exit_rsi", "short_entry_rsi",
            "short_exit_rsi", "allow_long", "allow_short", "regime_filter",
            "efficiency_ratio_period", "efficiency_ratio_max", "adx_period", "adx_max",
            "threshold_mode", "volatility_lookback", "high_volatility_ratio",
        }
        signal = mean_reversion.intraday.signal(
            ticker, bars, position_qty=position_qty,
            **{key: value for key, value in values.items() if key in signal_keys},
        )
        return replace(signal, strategy=name) if signal is not None else None
    if mode == "algo" and name in {"swing_trend_following", "swing_mean_reversion"}:
        module = ALGO_RULE_MODULES[name]
        values = {**ALGO_DEFAULT_PARAMETERS[name], **(parameters or {})}
        return module.signal(ticker, bars, position_qty=position_qty, parameters=values)
    if mode == "algo" and name in {"intraday_trend_following", "intraday_momentum", "weekly_trend_following", "weekly_momentum"}:
        values = direction_flags({**ALGO_DEFAULT_PARAMETERS[name], **(parameters or {})})
        if name.startswith("weekly_"):
            # Weekly entries follow their own enabled flag (or a research override); holdings keep their exits.
            enabled = runtime_enabled_override if runtime_enabled_override is not None else values.get("enabled", False)
            if not position_qty and not enabled:
                return None
        else:
            flag = STRATEGY_CATALOG[name].runtime_setting
            runtime_enabled = runtime_enabled_override
            if runtime_enabled is None and flag:
                runtime_enabled = getattr(get_algo_runtime_settings(), flag)
            # Holdings keep their own exit rules when entries are switched off.
            if not runtime_enabled and not position_qty:
                return None
            if not position_qty and not values.get("enabled", False):
                return None
        module = ALGO_RULE_MODULES[name]
        call_values = {key: value for key, value in values.items() if key not in {"enabled", "maximum_holding_sessions"}}
        call_values = _accepted_signal_kwargs(module.signal, call_values, name)
        signal = module.signal(ticker, bars, position_qty=position_qty, **call_values)
        return replace(signal, strategy=name) if signal is not None else None

    module = RULE_MODULES.get(name)
    if module is None:
        return None
    kwargs = {}
    if mode == "day":
        if name == "trend_following":
            kwargs = dict(DAY_DEFAULT_PARAMETERS[name])
        elif name in {"momentum", "mean_reversion"}:
            kwargs = dict(DAY_DEFAULT_PARAMETERS.get(name, ALGO_DEFAULT_PARAMETERS.get(name, {})))
    elif mode == "algo":
        if name == "intraday_mean_reversion":
            kwargs = dict(ALGO_DEFAULT_PARAMETERS[name])
    kwargs.update(parameters or {})
    kwargs = _accepted_signal_kwargs(module.signal, kwargs, name)
    if kwargs:
        return module.signal(ticker, bars, position_qty=position_qty, **kwargs)
    return module.signal(ticker, bars, position_qty=position_qty)


def live_parameters_snapshot() -> dict:
    """Effective parameters without a lab run's overrides: what the live system runs with."""
    saved = os.environ.pop("ALGO_LAB_PARAMETER_OVERRIDES", None)
    try:
        refresh_active_parameter_profile()
        return deepcopy(ALGO_DEFAULT_PARAMETERS)
    finally:
        if saved is not None:
            os.environ["ALGO_LAB_PARAMETER_OVERRIDES"] = saved
        refresh_active_parameter_profile()


__all__ = [
    "ALGO_DEFAULT_PARAMETERS", "PARAMETER_KEYS", "RULE_MODULES", "evaluate",
    "live_parameters_snapshot", "validate_parameter_profile",
]
