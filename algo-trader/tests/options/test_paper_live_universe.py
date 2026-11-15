"""Every options strategy trades the live eligible universe, and none trades when that selection is stale."""

import json

import options.paper as paper
from options.research.universe_selection import EligibleUniverseError
from runtime.paths import ROOT


def test_options_strategies_follow_the_live_eligible_universe(monkeypatch):
    monkeypatch.setattr("strategies.universe.selected_universe", lambda: {"tickers": ["nvda", "AMD"]})

    assert paper._live_options_underlyings() == ["NVDA", "AMD"]


def test_stale_selection_opens_no_new_names(monkeypatch):
    def stale():
        raise EligibleUniverseError("selector history is stale")

    monkeypatch.setattr("strategies.universe.selected_universe", stale)

    assert paper._live_options_underlyings() == []


def test_defaults_carry_no_static_underlying_lists():
    config = json.loads((ROOT / "options" / "config.default.json").read_text(encoding="utf-8"))

    for section in ("vrp", "directional_overlay", "long_volatility"):
        assert "underlyings" not in config[section], section
    assert "underlying_source" not in config["long_volatility"]


def test_dividend_symbols_cover_the_live_universe(monkeypatch):
    from options.market_inputs import configured_dividend_symbols

    monkeypatch.setattr("strategies.universe.selected_universe", lambda: {"tickers": ["nvda", "AMD"]})

    assert configured_dividend_symbols({"dividend_yields": {"KO": 0.03}}) == ["AMD", "KO", "NVDA"]
