"""Algo policy limits have one shared source for live and research paths."""

import json

from portfolio.config import (
    ALGO_MODE_CONFIG,
    ALGO_PORTFOLIO_COORDINATOR_CONFIG,
    get_algo_configuration,
    get_algo_research_controls,
)
from portfolio.config import (
    ALGO_MODE_CONFIG as LEGACY_ALGO_MODE_CONFIG,
    get_algo_runtime_settings,
)
from strategies.portfolio_coordinator import PortfolioCoordinatorConfig

POLICY = get_algo_configuration()["portfolio"]


def test_algo_daily_entry_budgets_are_shared_by_live_and_research():
    risk = ALGO_MODE_CONFIG["risk"]
    groups = risk["strategy_group_limits"]
    research = get_algo_research_controls()
    coordinator = PortfolioCoordinatorConfig()

    assert risk["max_trades_per_day"] == POLICY["max_daily_entries"]
    assert research["max_entries_per_day"] == POLICY["max_daily_entries"]
    assert ALGO_PORTFOLIO_COORDINATOR_CONFIG["max_daily_entries"] == POLICY["max_daily_entries"]
    assert ALGO_PORTFOLIO_COORDINATOR_CONFIG["max_intraday_entries"] == POLICY["max_intraday_entries"]
    assert ALGO_PORTFOLIO_COORDINATOR_CONFIG["max_swing_entries"] == POLICY["max_swing_entries"]
    assert groups["swing"]["max_entries_per_day"] == POLICY["max_swing_entries"]
    assert groups["intraday_core"]["max_entries_per_day"] == POLICY["max_intraday_core_entries"]
    assert coordinator.max_daily_entries == POLICY["max_daily_entries"]
    assert coordinator.max_intraday_entries == POLICY["max_intraday_entries"]
    assert coordinator.max_swing_entries == POLICY["max_swing_entries"]
    assert LEGACY_ALGO_MODE_CONFIG is ALGO_MODE_CONFIG


def test_research_controls_are_detached_from_live_risk_config():
    controls = get_algo_research_controls()
    controls["max_entries_per_strategy_per_day"]["swing_momentum"] = 99

    assert ALGO_MODE_CONFIG["risk"]["max_entries_per_strategy_per_day"]["swing_momentum"] == 3


def test_catalog_groups_preserve_risk_and_coordinator_membership():
    groups = ALGO_MODE_CONFIG["risk"]["strategy_group_limits"]

    assert groups["swing"]["strategies"] == [
        "swing_trend_following", "swing_momentum", "swing_mean_reversion",
        "swing_multi_factor", "swing_llm_driven",
    ]
    assert groups["intraday_core"]["strategies"] == [
        "intraday_mean_reversion", "intraday_trend_following", "intraday_momentum",
    ]
    assert set(PortfolioCoordinatorConfig().swing_core_strategy_ids) == {
        "swing_trend_following", "swing_momentum", "swing_mean_reversion", "swing_multi_factor", "swing_llm_driven",
    }



def _fixed_defaults(monkeypatch, tmp_path, changes):
    """Point the live configuration at a temp copy of the defaults with `changes` merged in."""
    import portfolio.config as portfolio_config

    def merge(base, extra):
        for key, value in extra.items():
            if isinstance(value, dict) and isinstance(base.get(key), dict):
                merge(base[key], value)
            else:
                base[key] = value
        return base

    data = merge(json.loads(portfolio_config.ALGO_STRATEGY_DEFAULTS_PATH.read_text(encoding="utf-8")), changes)
    path = tmp_path / "algo-strategy-config.default.json"
    path.write_text(json.dumps(data), encoding="utf-8")
    monkeypatch.setattr(portfolio_config, "ALGO_STRATEGY_DEFAULTS_PATH", path)
    return path


def test_runtime_settings_are_projected_from_strategy_configuration(monkeypatch, tmp_path):
    _fixed_defaults(monkeypatch, tmp_path, {"strategies": {"intraday_trend_following": {"enabled": True}}})

    settings = get_algo_runtime_settings()
    assert settings.enable_intraday_trend_following is True


def test_runtime_overlay_is_what_live_configuration_reads(monkeypatch, tmp_path):
    import portfolio.config as portfolio_config

    path = _fixed_defaults(monkeypatch, tmp_path, {})
    overlay = json.loads(path.read_text(encoding="utf-8"))
    overlay["strategies"]["weekly_trend_following"]["fast_period"] = 45
    path.with_name("algo-strategy-config.runtime.json").write_text(json.dumps(overlay), encoding="utf-8")

    live = get_algo_configuration()
    assert live["strategies"]["weekly_trend_following"]["fast_period"] == 45
    tracked = json.loads(path.read_text(encoding="utf-8"))
    assert tracked["strategies"]["weekly_trend_following"]["fast_period"] == 35
    assert portfolio_config._runtime_settings_path() == path.with_name("algo-strategy-config.runtime.json")
