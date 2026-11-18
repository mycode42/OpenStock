"""Equity signals stored from the live scan: the research sees what the overlay would have traded on."""

from datetime import datetime, timedelta, timezone

import pytest

from options.research import equity_signals
from options.research.dataset import _equity_signals_at


SCAN = datetime(2026, 11, 18, 15, 0, tzinfo=timezone.utc)
SIGNALS = [{"ticker": "AAPL", "action": "buy", "confidence": 0.8, "strategy": "swing_momentum"}]


def _portfolio(**overrides):
    base = {"last_scan_at": SCAN.isoformat(), "last_scan_status": "ok", "entries_paused": False, "last_signals": SIGNALS}
    base.update(overrides)
    return base


@pytest.fixture
def database(tmp_path):
    return tmp_path / "history.sqlite3"


def test_a_healthy_fresh_scan_is_what_the_overlay_sees(database):
    assert equity_signals.record_scan(_portfolio(), database=database)
    seen = equity_signals.signals_at(SCAN + timedelta(minutes=5), database=database)
    assert [row["ticker"] for row in seen] == ["AAPL"]
    assert seen[0]["known_at"] == SCAN.isoformat()


def test_no_signals_before_any_scan_or_after_the_freshness_limit(database):
    assert equity_signals.signals_at(SCAN, database=database) == []
    equity_signals.record_scan(_portfolio(), database=database)
    assert equity_signals.signals_at(SCAN + timedelta(seconds=901), database=database) == []


@pytest.mark.parametrize("override", [{"last_scan_status": "degraded"}, {"entries_paused": True}])
def test_an_unhealthy_or_paused_scan_gives_the_overlay_nothing(database, override):
    equity_signals.record_scan(_portfolio(**override), database=database)
    assert equity_signals.signals_at(SCAN + timedelta(minutes=1), database=database) == []


def test_saving_the_same_scan_again_keeps_the_final_status(database):
    equity_signals.record_scan(_portfolio(last_scan_status="degraded"), database=database)
    equity_signals.record_scan(_portfolio(last_scan_status="ok"), database=database)
    assert [row["ticker"] for row in equity_signals.signals_at(SCAN, database=database)] == ["AAPL"]


def test_a_scan_without_a_timestamp_is_not_recorded(database):
    assert equity_signals.record_scan({"last_signals": SIGNALS}, database=database) is False


def test_research_rows_fall_back_to_the_recorded_scan_when_they_carry_no_signals(database, monkeypatch):
    equity_signals.record_scan(_portfolio(), database=database)
    monkeypatch.setattr(equity_signals, "DEFAULT_DATABASE", database)
    stored = _equity_signals_at({"equity_signals": []}, SCAN + timedelta(minutes=2))
    assert [row["ticker"] for row in stored] == ["AAPL"]
    kept = _equity_signals_at({"equity_signals": [{"ticker": "MSFT"}]}, SCAN)
    assert kept == [{"ticker": "MSFT"}]
