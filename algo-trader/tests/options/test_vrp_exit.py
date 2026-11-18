"""VRP iron condors: the stop and holding-limit exits are planned from broker marks and the entry credit."""

from datetime import datetime, timedelta, timezone

import pytest

from options import journal as journal_module
from options import paper
from options.journal import OptionsJournal


NOW = datetime(2026, 11, 18, 15, 0, tzinfo=timezone.utc)
CONFIG = {"stop_loss_credit_multiple": 2.0, "max_holding_days": 21}
LEGS = [
    ("SPY261220P00400000", "buy", 1, 0.50, 0.40, 0.45),
    ("SPY261220P00430000", "sell", -1, 1.50, 4.00, 4.10),
    ("SPY261220C00500000", "sell", -1, 1.50, 0.10, 0.12),
    ("SPY261220C00530000", "buy", 1, 0.50, 0.40, 0.45),
]


@pytest.fixture(autouse=True)
def _journal_in_tmp(tmp_path, monkeypatch):
    monkeypatch.setattr(journal_module, "DATA_DIR", tmp_path)


def _journal_with_condor(entry_at, *, legs=LEGS):
    journal = OptionsJournal("vrp-test-account")
    journal.append("orders", {
        "client_order_id": "vrp-entry-1",
        "signal": {"strategy": paper.VRP_STRATEGY_ID, "underlying": "SPY", "created_at": entry_at.isoformat(),
                   "reason": "test condor"},
        "order": {"legs": [{"symbol": symbol, "side": side, "ratio_qty": "1"} for symbol, side, *_ in legs]},
        "broker_response": {"status": "filled", "filled_qty": "1"},
    })
    return journal


def _positions_and_audit(legs=LEGS, *, put_ask=None):
    positions, audit = [], []
    for symbol, _side, qty, entry, bid, ask in legs:
        positions.append({"symbol": symbol, "qty": str(qty), "avg_entry_price": str(entry)})
        mark_ask = put_ask if (put_ask is not None and symbol == "SPY261220P00430000") else ask
        audit.append({"symbol": symbol, "bid": bid, "ask": mark_ask, "multiplier": 100, "expiration": "2026-12-20"})
    return positions, audit


def _plans(journal, positions, audit, *, now=NOW, config=CONFIG):
    return paper._vrp_exit_plans(
        journal=journal, broker_orders=[], positions=positions, position_audit=audit,
        now=now, config=config, slippage_per_contract=5.0,
    )


def test_entry_credit_and_pnl_are_read_from_fills_and_marks():
    journal = _journal_with_condor(NOW - timedelta(days=1))
    positions, audit = _positions_and_audit()
    (plan,) = _plans(journal, positions, audit)
    assert plan["entry_credit"] == pytest.approx(200.0)
    # The marks are the close prices: pnl if closed now is the credit less the cost to buy back.
    assert plan["pnl_if_closed"] == pytest.approx(200.0 + plan["current_value"])
    assert plan["exit_reason"] is None and plan["order"] is None


def test_the_stop_closes_the_condor_once_the_loss_reaches_twice_the_credit():
    journal = _journal_with_condor(NOW - timedelta(days=1))
    positions, audit = _positions_and_audit(put_ask=7.00)
    (plan,) = _plans(journal, positions, audit)
    assert plan["pnl_if_closed"] <= -400.0
    assert plan["exit_reason"] == "structure_stop_loss"
    order = plan["order"]
    assert order["order_class"] == "mleg" and order["type"] == "limit" and order["qty"] == "1"
    assert float(order["limit_price"]) > 0
    assert {leg["side"] for leg in order["legs"]} == {"buy", "sell"}
    assert len(order["legs"]) == 4


def test_the_holding_limit_closes_an_old_condor_even_at_a_profit():
    journal = _journal_with_condor(NOW - timedelta(days=30))
    positions, audit = _positions_and_audit()
    (plan,) = _plans(journal, positions, audit)
    assert plan["held_days"] >= 21
    assert plan["exit_reason"] == "maximum_holding_period"


def test_unset_limits_mean_no_exit():
    journal = _journal_with_condor(NOW - timedelta(days=30))
    positions, audit = _positions_and_audit(put_ask=7.00)
    (plan,) = _plans(journal, positions, audit, config={})
    assert plan["exit_reason"] is None


def test_a_condor_missing_a_leg_is_not_managed():
    journal = _journal_with_condor(NOW - timedelta(days=1))
    positions, audit = _positions_and_audit()
    assert _plans(journal, positions[:-1], audit[:-1]) == []


def test_other_strategies_are_ignored():
    journal = _journal_with_condor(NOW - timedelta(days=1))
    journal.append("orders", {
        "client_order_id": "overlay-entry",
        "signal": {"strategy": "options_directional_overlay", "created_at": NOW.isoformat()},
        "order": {"legs": [{"symbol": LEGS[0][0], "side": "buy", "ratio_qty": "1"}] * 4},
        "broker_response": {"status": "filled", "filled_qty": "1"},
    })
    positions, audit = _positions_and_audit(put_ask=7.00)
    plans = _plans(journal, positions, audit)
    assert [plan["entry_client_order_id"] for plan in plans] == ["vrp-entry-1"]
