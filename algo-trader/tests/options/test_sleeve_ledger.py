"""Options sleeve P&L ledger: cash flows, assignments, and the sleeve's own equity."""

from datetime import datetime, timezone

import pytest

from options import journal as journal_module
from options import sleeve_ledger
from options.journal import OptionsJournal


ACCOUNT = "shared-test-account"
NOW = datetime(2026, 11, 18, 15, 0, tzinfo=timezone.utc)
CALL = "AAPL261120C00100000"
PUT = "SPY261120P00050000"


class FakeClient:
    account_id = ACCOUNT

    def __init__(self, *, positions=(), activities=None):
        self._positions = list(positions)
        self._activities = activities or {}

    def all_positions(self):
        return list(self._positions)

    def activities(self, activity_type, *, after=None):
        return list(self._activities.get(activity_type, []))


@pytest.fixture(autouse=True)
def _journal_in_tmp(tmp_path, monkeypatch):
    monkeypatch.setattr(journal_module, "DATA_DIR", tmp_path)


def _fill(activity_id, symbol, side, price, qty=1):
    return {"id": activity_id, "symbol": symbol, "side": side, "price": str(price), "qty": str(qty),
            "transaction_time": "2026-11-18T15:01:00Z"}


def test_option_fill_cash_follows_the_side_and_multiplier():
    buy = sleeve_ledger._activity_flow("FILL", _fill("1", CALL, "buy", 2.0))
    sell = sleeve_ledger._activity_flow("FILL", _fill("2", CALL, "sell", 2.0, qty=2))
    assert buy["cash"] == pytest.approx(-200.0) and buy["shares"] == 0.0
    assert sell["cash"] == pytest.approx(400.0)


def test_equity_fills_are_not_part_of_the_sleeve():
    assert sleeve_ledger._activity_flow("FILL", {"id": "9", "symbol": "SPY", "side": "buy", "price": "500", "qty": "1"}) is None


def test_short_put_assignment_delivers_shares_at_the_strike():
    flow = sleeve_ledger._activity_flow("OPASN", {"id": "3", "symbol": PUT, "qty": "1"})
    assert flow["shares"] == pytest.approx(100.0)
    assert flow["cash"] == pytest.approx(-5000.0)
    assert flow["underlying"] == "SPY"


def test_short_call_assignment_delivers_shares_away_at_the_strike():
    flow = sleeve_ledger._activity_flow("OPASN", {"id": "4", "symbol": CALL, "qty": "1"})
    assert flow["shares"] == pytest.approx(-100.0)
    assert flow["cash"] == pytest.approx(10000.0)


def test_long_call_exercise_receives_shares_and_pays_the_strike():
    flow = sleeve_ledger._activity_flow("OPEXC", {"id": "5", "symbol": CALL, "qty": "1"})
    assert flow["shares"] == pytest.approx(100.0)
    assert flow["cash"] == pytest.approx(-10000.0)


def test_sleeve_equity_is_base_plus_marks_plus_cash_flows():
    journal = OptionsJournal(ACCOUNT)
    # The ledger opens on an empty sleeve, as it does in live use.
    opened = sleeve_ledger.state(FakeClient(), account_equity=100000.0, share=0.3, now=NOW, journal=journal)
    assert opened["base_equity"] == pytest.approx(30000.0)
    # Then the sleeve bought one call for 200 and it is now worth 250: P&L is +50.
    client = FakeClient(
        positions=[{"symbol": CALL, "asset_class": "us_option", "market_value": "250"}],
        activities={"FILL": [_fill("10", CALL, "buy", 2.0)]},
    )
    state = sleeve_ledger.state(client, account_equity=100000.0, share=0.3, now=NOW, journal=journal)
    assert state["pnl"] == pytest.approx(50.0)
    assert state["equity"] == pytest.approx(30050.0)


def test_sleeve_pnl_is_unchanged_through_an_assignment():
    # Sold a put for 200, then it was assigned at 50 with the stock at 48: the sleeve has lost nothing
    # beyond the premium it kept, so the P&L is zero.
    journal = OptionsJournal(ACCOUNT)
    client = FakeClient(activities={"FILL": [_fill("20", PUT, "sell", 2.0)]})
    sleeve_ledger.state(client, account_equity=100000.0, share=0.3, now=NOW, journal=journal)

    client = FakeClient(
        positions=[{"symbol": "SPY", "asset_class": "us_equity", "qty": "100", "market_value": "4800", "current_price": "48"}],
        activities={"FILL": [_fill("20", PUT, "sell", 2.0)], "OPASN": [{"id": "21", "symbol": PUT, "qty": "1"}]},
    )
    state = sleeve_ledger.state(client, account_equity=100000.0, share=0.3, now=NOW, journal=journal)
    assert state["owned_shares"] == {"SPY": 100.0}
    assert state["owned_share_market_value"] == pytest.approx(4800.0)
    assert state["pnl"] == pytest.approx(0.0)


def test_repeated_polls_never_count_an_activity_twice():
    journal = OptionsJournal(ACCOUNT)
    client = FakeClient(
        positions=[{"symbol": CALL, "asset_class": "us_option", "market_value": "250"}],
        activities={"FILL": [_fill("30", CALL, "buy", 2.0)]},
    )
    first = sleeve_ledger.state(client, account_equity=100000.0, share=0.3, now=NOW, journal=journal)
    second = sleeve_ledger.state(client, account_equity=100000.0, share=0.3, now=NOW, journal=journal)
    assert first["equity"] == pytest.approx(second["equity"])
    assert len(journal.records("sleeve_activity")) == 1


def test_base_is_written_once_and_fixes_the_sleeve_start():
    journal = OptionsJournal(ACCOUNT)
    sleeve_ledger.state(FakeClient(), account_equity=100000.0, share=0.3, now=NOW, journal=journal)
    later = sleeve_ledger.state(FakeClient(), account_equity=250000.0, share=0.3, now=NOW, journal=journal)
    assert later["base_equity"] == pytest.approx(30000.0)
    assert len(journal.records("sleeve_base")) == 1
