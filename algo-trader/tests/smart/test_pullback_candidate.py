"""Tests for the isolated Smart pullback research candidate and replay."""

from datetime import datetime, timedelta
import json
from pathlib import Path
from zoneinfo import ZoneInfo

import pytest

from smart import pullback_candidate as candidate
from smart import overnight_cycle_research as overnight
from smart.pullback_replay import replay


ET = ZoneInfo("America/New_York")


def test_reference_high_uses_only_twenty_completed_sessions():
    assert candidate.reference_high([100.0] * 19) is None
    assert candidate.reference_high([100.0] * 19 + [110.0]) == 110.0
    # The caller supplies completed sessions only, so the latest supplied
    # session remains part of the trailing 20-session window.
    assert candidate.reference_high([100.0] * 20 + [200.0]) == 200.0


def test_entry_signal_requires_confident_pullback_and_lower_half_of_session():
    signal = candidate.entry_signal(
        price=125.0,
        anchor=134.0,
        session_low=124.0,
        session_high=126.0,
    )
    assert signal is not None
    assert signal.drawdown == pytest.approx(1 - 125 / 134)
    assert signal.confidence == pytest.approx(0.5)
    assert signal.session_location == pytest.approx(0.5)

    assert candidate.entry_signal(
        price=130.0,
        anchor=134.0,
        session_low=129.0,
        session_high=131.0,
    ) is None
    assert candidate.entry_signal(
        price=125.0,
        anchor=134.0,
        session_low=124.0,
        session_high=125.5,
    ) is None


def test_h20_entry_ceiling_includes_the_requested_deeper_smart_signal():
    assert candidate.ENTRY_DRAWDOWN_MAX == pytest.approx(0.2661)
    assert candidate.entry_signal(
        price=100.5,
        anchor=134.0,
        session_low=100.0,
        session_high=101.0,
    ) is not None
    assert candidate.entry_signal(
        price=97.82,
        anchor=134.0,
        session_low=97.0,
        session_high=98.0,
    ) is None


def test_confidence_sizing_maps_user_price_examples_and_uses_factor_as_soft_tilt():
    drawdown_125 = 1 - 125 / 134
    drawdown_110 = 1 - 110 / 134
    assert candidate.target_deployment_fraction(drawdown_125, 0.5) == pytest.approx(0.30)
    assert candidate.target_deployment_fraction(drawdown_110, 0.0) == pytest.approx(0.90)
    assert candidate.target_deployment_fraction(drawdown_110, 1.0) == pytest.approx(0.90)
    assert candidate.target_deployment_fraction(0.20, 0.5) == pytest.approx(0.90)
    assert candidate.target_deployment_fraction(0.50, 0.5) == 0.0
    assert candidate.target_deployment_fraction(drawdown_125, None) == pytest.approx(0.30)
    middle_drawdown = (drawdown_125 + drawdown_110) / 2
    assert candidate.target_deployment_fraction(middle_drawdown, 0.0) == pytest.approx(0.54)
    assert candidate.target_deployment_fraction(middle_drawdown, 1.0) == pytest.approx(0.66)


def test_add_is_immediately_eligible_when_price_falls_two_percent():
    assert candidate.add_is_eligible(current_price=98.0, last_buy_price=100.0, sessions_since_trade=0)
    assert not candidate.add_is_eligible(current_price=99.0, last_buy_price=100.0, sessions_since_trade=0)


def test_add_threshold_reads_the_live_strategy_setting(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    settings_path = tmp_path / "strategy-settings.json"
    settings_path.write_text(json.dumps({
        "version": 1,
        "min_add_drop_from_last_buy_pct": 0.25,
    }), encoding="utf-8")
    monkeypatch.setenv("SMART_STRATEGY_SETTINGS_PATH", str(settings_path))

    assert candidate.add_is_eligible(current_price=99.7, last_buy_price=100.0)
    assert not candidate.add_is_eligible(current_price=99.8, last_buy_price=100.0)
    assert candidate.add_is_eligible(
        current_price=98.0,
        last_buy_price=100.0,
        minimum_drop_pct=candidate.DEFAULT_STRATEGY_SETTINGS["min_add_drop_from_last_buy_pct"],
    )


def test_overnight_caution_multiplier_scales_with_drop_or_elapsed_sessions():
    assert candidate.post_win_size_multiplier(
        minimum_fraction=0.25,
        drawdown_from_peak=0.0,
        drop_to_full_size=0.25,
        sessions_since_trigger=0,
        sessions_to_full_size=5,
    ) == pytest.approx(0.25)
    assert candidate.post_win_size_multiplier(
        minimum_fraction=0.25,
        drawdown_from_peak=0.125,
        drop_to_full_size=0.25,
        sessions_since_trigger=0,
        sessions_to_full_size=5,
    ) == pytest.approx(0.625)
    assert candidate.post_win_size_multiplier(
        minimum_fraction=0.25,
        drawdown_from_peak=0.0,
        drop_to_full_size=0.25,
        sessions_since_trigger=5,
        sessions_to_full_size=5,
    ) == pytest.approx(1.0)


def test_overnight_caution_keeps_buy_size_positive_and_scales_dynamically():
    early = candidate.post_win_size_multiplier(
        minimum_fraction=0.50,
        drawdown_from_peak=0.0,
        drop_to_full_size=0.10,
        sessions_since_trigger=1,
        sessions_to_full_size=4,
    )
    after_two_sessions = candidate.post_win_size_multiplier(
        minimum_fraction=0.50,
        drawdown_from_peak=0.0,
        drop_to_full_size=0.10,
        sessions_since_trigger=2,
        sessions_to_full_size=4,
    )
    on_deep_drop = candidate.post_win_size_multiplier(
        minimum_fraction=0.50,
        drawdown_from_peak=0.10,
        drop_to_full_size=0.10,
        sessions_since_trigger=1,
        sessions_to_full_size=4,
    )
    assert early == pytest.approx(0.625)
    assert after_two_sessions == pytest.approx(0.75)
    assert on_deep_drop == pytest.approx(1.0)
    assert 0 < early < after_two_sessions < on_deep_drop


def test_post_win_sizing_parameters_accept_user_drop_and_time_ranges():
    assert candidate.post_win_size_multiplier(
        minimum_fraction=0.50,
        drawdown_from_peak=0.025,
        drop_to_full_size=0.05,
        sessions_since_trigger=1,
        sessions_to_full_size=3,
    ) == pytest.approx(0.75)
    assert candidate.post_win_size_multiplier(
        minimum_fraction=0.50,
        drawdown_from_peak=0.125,
        drop_to_full_size=0.25,
        sessions_since_trigger=1,
        sessions_to_full_size=5,
    ) == pytest.approx(0.75)


def test_overnight_parameter_sweep_applies_positive_size_to_each_valid_signal():
    window = {
        "first_h20_signal": {"price": 100.0},
        "drawdown_from_post_win_peak": 0.02,
        "sessions_to_signal": 1,
        "base_deployment_fraction": 0.30,
    }
    results = overnight.parameter_sweep([window])
    assert len(results) == 45
    assert all(row["windows_with_signal"] == 1 for row in results)
    assert all(row["mean_notional_per_100k_free_cash_usd"] > 0 for row in results)


def test_target_prices_distinguish_sideways_trim_and_full_exit():
    targets = candidate.target_prices(100.0)
    assert targets == {"sideways_trim": 101.0, "full_exit": 105.0}


def test_replay_enters_on_next_bar_not_the_signal_bar():
    bars = []
    first = datetime(2026, 1, 5, 9, 30, tzinfo=ET)
    cursor = first.date()
    sessions = []
    while len(sessions) < 20:
        if cursor.weekday() < 5:
            sessions.append(cursor)
        cursor += timedelta(days=1)
    for day in sessions:
        stamp = datetime.combine(day, first.timetz().replace(tzinfo=None), tzinfo=ET)
        bars.append({"t": stamp.astimezone(ZoneInfo("UTC")).isoformat(), "o": 100, "h": 100, "l": 99, "c": 100, "v": 1000})

    signal_day = datetime.combine(cursor, first.timetz().replace(tzinfo=None), tzinfo=ET)
    bars.extend([
        {"t": signal_day.astimezone(ZoneInfo("UTC")).isoformat(), "o": 93.1, "h": 93.5, "l": 93.0, "c": 93.1, "v": 1000},
        {"t": (signal_day + timedelta(minutes=5)).astimezone(ZoneInfo("UTC")).isoformat(), "o": 93.1, "h": 93.3, "l": 93.0, "c": 93.1, "v": 1000},
    ])
    result = replay(bars, use_factor_tilt=False)
    assert result["entry_fills"] == 1
    assert result["post_win_caution_enabled"] is False
    buy = next(order for order in result["orders"] if order["side"] == "buy")
    assert buy["time"] == bars[-1]["t"]
    assert buy["fill"] >= buy["signal_close"]
    assert buy["notional_usd"] < 32_000


def test_deep_confidence_signal_targets_ninety_percent_in_one_buy():
    bars = []
    first = datetime(2026, 1, 5, 9, 30, tzinfo=ET)
    cursor = first.date()
    sessions = []
    while len(sessions) < 20:
        if cursor.weekday() < 5:
            sessions.append(cursor)
        cursor += timedelta(days=1)
    for day in sessions:
        stamp = datetime.combine(day, first.timetz().replace(tzinfo=None), tzinfo=ET)
        bars.append({"t": stamp.astimezone(ZoneInfo("UTC")).isoformat(), "o": 134, "h": 134, "l": 133, "c": 134, "v": 1000})
    signal_day = datetime.combine(cursor, first.timetz().replace(tzinfo=None), tzinfo=ET)
    bars.extend([
        {"t": signal_day.astimezone(ZoneInfo("UTC")).isoformat(), "o": 110, "h": 112, "l": 109, "c": 110, "v": 1000},
        {"t": (signal_day + timedelta(minutes=5)).astimezone(ZoneInfo("UTC")).isoformat(), "o": 110, "h": 111, "l": 109.5, "c": 110, "v": 1000},
    ])
    result = replay(bars, use_factor_tilt=False)
    buy = next(order for order in result["orders"] if order["side"] == "buy")
    assert buy["target_deployment_pct"] == 90.0
    assert 89_800 <= buy["notional_usd"] < 90_000
    assert buy["fees_usd"] > 0


def test_opening_hour_five_percent_spike_sells_the_whole_position():
    bars = _bars_with_initial_entry()
    next_day = datetime.fromisoformat(bars[-1]["t"]).astimezone(ET).date() + timedelta(days=1)
    while next_day.weekday() >= 5:
        next_day += timedelta(days=1)
    spike_time = datetime.combine(next_day, datetime.min.time(), tzinfo=ET).replace(hour=9, minute=30)
    bars.append({
        "t": spike_time.astimezone(ZoneInfo("UTC")).isoformat(),
        "o": 98.0, "h": 99.0, "l": 97.8, "c": 98.8, "v": 1000,
    })
    result = replay(bars, use_factor_tilt=False)
    sell = next(order for order in result["orders"] if order["side"] == "sell")
    buy = next(order for order in result["orders"] if order["side"] == "buy")
    assert sell["reason"] == "opening_spike_5pct"
    assert sell["qty"] == buy["qty"]
    assert result["open_positions_at_end"] == 0


def test_sideways_one_percent_profit_sells_only_twenty_percent():
    bars = _bars_with_initial_entry()
    next_day = datetime.fromisoformat(bars[-1]["t"]).astimezone(ET).date() + timedelta(days=1)
    while next_day.weekday() >= 5:
        next_day += timedelta(days=1)
    trim_time = datetime.combine(next_day, datetime.min.time(), tzinfo=ET).replace(hour=11, minute=0)
    open_time = datetime.combine(next_day, datetime.min.time(), tzinfo=ET).replace(hour=9, minute=30)
    bars.extend([
        {
            "t": open_time.astimezone(ZoneInfo("UTC")).isoformat(),
            "o": 93.8, "h": 94.0, "l": 93.7, "c": 93.9, "v": 1000,
        },
        {
            "t": trim_time.astimezone(ZoneInfo("UTC")).isoformat(),
            "o": 94.0, "h": 94.8, "l": 93.8, "c": 94.2, "v": 1000,
        },
    ])
    result = replay(bars, use_factor_tilt=False)
    sell = next(order for order in result["orders"] if order["side"] == "sell")
    buy = next(order for order in result["orders"] if order["side"] == "buy")
    assert sell["reason"] == "sideways_trim_1pct"
    assert sell["qty"] == max(1, int(buy["qty"] * 0.20))
    assert result["open_positions_at_end"] == 1
    assert sell["fees_usd"] > 0


def test_two_profitable_full_closes_trigger_reduced_size_without_blocking_next_signal():
    bars = []
    day = datetime(2026, 1, 5, 9, 30, tzinfo=ET)
    completed_sessions = 0
    while completed_sessions < 20:
        if day.weekday() < 5:
            bars.append({
                "t": day.astimezone(ZoneInfo("UTC")).isoformat(),
                "o": 100.0, "h": 100.0, "l": 99.0, "c": 100.0, "v": 1000,
            })
            completed_sessions += 1
        day += timedelta(days=1)

    signal_dates = []
    while len(signal_dates) < 3:
        if day.weekday() < 5:
            signal_dates.append(day.date())
        day += timedelta(days=1)
    # Include the signal bar's next-bar entry, then a fresh H20 signal after
    # each completed full exit, and finally the post-win caution entry.
    entry_day = signal_dates[0]
    prices = [
        (entry_day, 93.1, 93.5, 93.0, 93.1),
        (entry_day, 93.1, 93.3, 93.0, 93.1),
        (signal_dates[1], 98.2, 98.3, 98.0, 98.1),
        (signal_dates[2], 93.1, 93.5, 93.0, 93.1),
        (signal_dates[2], 93.1, 93.3, 93.0, 93.1),
    ]
    next_cycle_date = signal_dates[2] + timedelta(days=1)
    while next_cycle_date.weekday() >= 5:
        next_cycle_date += timedelta(days=1)
    prices.append((next_cycle_date, 98.2, 98.3, 98.0, 98.1))
    caution_date = next_cycle_date + timedelta(days=1)
    while caution_date.weekday() >= 5:
        caution_date += timedelta(days=1)
    prices.extend([
        (caution_date, 93.1, 93.5, 93.0, 93.1),
        (caution_date, 93.1, 93.3, 93.0, 93.1),
    ])
    for trade_date, op, hi, lo, close in prices:
        if any(row["t"] == datetime.combine(trade_date, datetime.min.time(), tzinfo=ET).replace(hour=9, minute=30).astimezone(ZoneInfo("UTC")).isoformat() for row in bars):
            stamp = datetime.combine(trade_date, datetime.min.time(), tzinfo=ET).replace(hour=9, minute=35)
        else:
            stamp = datetime.combine(trade_date, datetime.min.time(), tzinfo=ET).replace(hour=9, minute=30)
        bars.append({
            "t": stamp.astimezone(ZoneInfo("UTC")).isoformat(),
            "o": op, "h": hi, "l": lo, "c": close, "v": 1000,
        })

    result = replay(bars, use_factor_tilt=False, post_win_caution=True)
    assert result["post_win_caution_episodes"] == 1
    assert result["reduced_size_buy_fills"] == 1
    caution_buy = [order for order in result["orders"] if order["side"] == "buy"][-1]
    assert caution_buy["post_win_size_multiplier"] < 1.0
    assert caution_buy["target_deployment_pct"] > 0


def _bars_with_initial_entry():
    bars = []
    first = datetime(2026, 1, 5, 9, 30, tzinfo=ET)
    cursor = first.date()
    sessions = []
    while len(sessions) < 20:
        if cursor.weekday() < 5:
            sessions.append(cursor)
        cursor += timedelta(days=1)
    for day in sessions:
        stamp = datetime.combine(day, first.timetz().replace(tzinfo=None), tzinfo=ET)
        bars.append({"t": stamp.astimezone(ZoneInfo("UTC")).isoformat(), "o": 100, "h": 100, "l": 99, "c": 100, "v": 1000})
    signal_day = datetime.combine(cursor, first.timetz().replace(tzinfo=None), tzinfo=ET)
    bars.extend([
        {"t": signal_day.astimezone(ZoneInfo("UTC")).isoformat(), "o": 93.1, "h": 93.5, "l": 93.0, "c": 93.1, "v": 1000},
        {"t": (signal_day + timedelta(minutes=5)).astimezone(ZoneInfo("UTC")).isoformat(), "o": 93.1, "h": 93.3, "l": 93.0, "c": 93.1, "v": 1000},
    ])
    return bars
