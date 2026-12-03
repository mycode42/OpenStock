from datetime import date, timedelta

from smart.research_candidate import evaluate_candidate


def _daily_history():
    rows = []
    day = date(2026, 10, 1)
    for index in range(20):
        current = day + timedelta(days=index)
        rows.append({"t": f"{current.isoformat()}T13:30:00Z", "h": 100, "l": 95, "c": 98})
    return rows


def _input(*, side="buy", **extra):
    return {
        "symbol": "SPCX",
        "side": side,
        "chart_range": "1D",
        "timestamp": "2026-11-10T14:30:00Z",
        "price": 90,
        "daily_bars": _daily_history(),
        "intraday_bars": [
            {"t": "2026-11-10T14:25:00Z", "h": 96, "l": 88, "c": 91},
            {"t": "2026-11-10T14:30:00Z", "h": 94, "l": 89, "c": 90},
        ],
        **extra,
    }


def test_buy_candidate_matches_shared_h20_signal_and_session_range():
    result = evaluate_candidate(_input())

    assert result["status"] == "matched"
    assert result["matches_signal"] is True
    assert result["reference_high"] == 100
    assert abs(result["drawdown_pct"] - 10) < 1e-9
    assert result["session_range"] == {"low": 88, "high": 96}
    assert result["parameters"]["strategy_version"] == "smart-pullback-research-v2"


def test_buy_candidate_uses_short_available_history_for_research_only():
    result = evaluate_candidate(_input(daily_bars=_daily_history()[:8]))

    assert result["status"] == "matched"
    assert result["reference_high"] == 100
    assert result["reference_sessions_available"] == 8
    assert result["reference_sessions_used"] == 8
    assert result["reference_basis"] == "available_history_high"
    assert result["live_eligible"] is False
    assert "Research comparison only" in result["reason"]
    assert "still requires 20 sessions for H20" in result["reason"]


def test_buy_candidate_without_any_completed_history_stays_unverified():
    result = evaluate_candidate(_input(daily_bars=[]))

    assert result["status"] == "unverified"
    assert result["reference_sessions_available"] == 0
    assert result["live_eligible"] is False
    assert "No completed sessions are available" in result["reason"]


def test_buy_candidate_reports_current_h20_range_mismatch():
    result = evaluate_candidate(_input(intraday_bars=[
        {"t": "2026-11-10T14:30:00Z", "h": 99, "l": 89, "c": 95},
    ]))

    assert result["status"] == "not_matched"
    assert result["matches_signal"] is False
    assert "active band" in result["reason"]


def test_sell_candidate_uses_the_shared_exit_targets_and_execution_allowance():
    result = evaluate_candidate(_input(
        side="sell",
        average_entry_price=100,
        intraday_bars=[{"t": "2026-11-10T14:30:00Z", "h": 106, "l": 99, "c": 105}],
    ))

    assert result["status"] == "matched"
    assert result["sell_signal"] == "full_exit"
    assert result["sell_targets"]["full_exit"] == 105


def test_sell_candidate_requires_an_entry_reference():
    result = evaluate_candidate(_input(side="sell"))

    assert result["status"] == "needs_entry_reference"
    assert result["matches_signal"] is False
