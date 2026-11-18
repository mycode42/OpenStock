"""A VRP condor with an assigned leg: close the surviving legs, and hold the share sale until they are gone."""

from datetime import datetime, timedelta, timezone

import pytest

from options import journal as journal_module
from options import paper
from options.journal import OptionsJournal


NOW = datetime(2026, 11, 18, 15, 0, tzinfo=timezone.utc)
PUT_SHORT = "SPY261220P00430000"
LEGS = [
    ("SPY261220P00400000", "buy", 1, 0.50, 0.40, 0.45),
    ("SPY261220P00430000", "sell", -1, 1.50, 4.00, 4.10),
    ("SPY261220C00500000", "sell", -1, 1.50, 0.10, 0.12),
    ("SPY261220C00530000", "buy", 1, 0.50, 0.40, 0.45),
]


@pytest.fixture(autouse=True)
def _journal_in_tmp(tmp_path, monkeypatch):
    monkeypatch.setattr(journal_module, "DATA_DIR", tmp_path)


def _journal(*, assigned_symbol=None, activity="OPASN"):
    journal = OptionsJournal("assign-test-account")
    journal.append("orders", {
        "client_order_id": "vrp-entry-1",
        "signal": {"strategy": paper.VRP_STRATEGY_ID, "underlying": "SPY", "created_at": NOW.isoformat()},
        "order": {"legs": [{"symbol": symbol, "side": side, "ratio_qty": "1"} for symbol, side, *_ in LEGS]},
        "broker_response": {"status": "filled", "filled_qty": "1"},
    })
    if assigned_symbol:
        journal.append("sleeve_activity", {"activity_id": "a1", "activity_type": activity, "symbol": assigned_symbol, "cash": 0.0, "shares": 100.0})
    return journal


def _rows(legs):
    positions = [{"symbol": s, "qty": str(q), "avg_entry_price": str(e)} for s, _side, q, e, _b, _a in legs]
    audit = [{"symbol": s, "bid": b, "ask": a, "multiplier": 100, "expiration": "2026-12-20"} for s, _side, _q, _e, b, a in legs]
    return positions, audit


def _plans(journal, positions, audit):
    return paper._vrp_assignment_close_plans(
        journal=journal, positions=positions, position_audit=audit, now=NOW, slippage_per_contract=5.0,
    )


def test_an_assigned_short_put_closes_the_three_surviving_legs():
    journal = _journal(assigned_symbol=PUT_SHORT)
    remaining = [leg for leg in LEGS if leg[0] != PUT_SHORT]
    positions, audit = _rows(remaining)
    plans, broken = _plans(journal, positions, audit)
    assert broken == {"SPY"}
    (plan,) = plans
    assert plan["assigned_legs"] == [PUT_SHORT]
    order = plan["order"]
    assert order["order_class"] == "mleg" and len(order["legs"]) == 3
    assert {leg["symbol"] for leg in order["legs"]} == {leg[0] for leg in remaining}
    sides = {leg["symbol"]: leg["side"] for leg in order["legs"]}
    assert sides["SPY261220C00500000"] == "buy"  # the short call is bought back
    assert sides["SPY261220P00400000"] == "sell"  # the long put is sold


def test_a_single_surviving_leg_is_closed_through_the_quote():
    journal = _journal(assigned_symbol=PUT_SHORT)
    remaining = [leg for leg in LEGS if leg[0] == "SPY261220C00530000"]
    positions, audit = _rows(remaining)
    (plan,), _broken = _plans(journal, positions, audit)
    order = plan["order"]
    assert "legs" not in order and order["symbol"] == "SPY261220C00530000"
    assert order["side"] == "sell"
    assert float(order["limit_price"]) < 0.40  # 25 bp inside the bid


def test_a_leg_that_expired_worthless_is_not_an_assignment():
    journal = _journal()  # no OPASN or OPEXC for the missing leg
    positions, audit = _rows([leg for leg in LEGS if leg[0] != PUT_SHORT])
    assert _plans(journal, positions, audit) == ([], set())


def test_an_intact_condor_is_left_to_its_normal_exits():
    journal = _journal(assigned_symbol=PUT_SHORT)
    positions, audit = _rows(LEGS)
    assert _plans(journal, positions, audit) == ([], set())


def test_no_close_without_a_mark_for_every_surviving_leg():
    journal = _journal(assigned_symbol=PUT_SHORT)
    remaining = [leg for leg in LEGS if leg[0] != PUT_SHORT]
    positions, audit = _rows(remaining)
    audit = [row for row in audit if row["symbol"] != "SPY261220C00500000"]
    assert _plans(journal, positions, audit) == ([], {"SPY"})


def test_shares_are_not_sold_while_the_condor_on_that_underlying_has_legs_open():
    from options.journal import OptionsJournal as _J
    from options import paper as _paper

    class Client:
        account_id = "assign-test-account"

        def stock_orders_since(self, after):
            return []

        def stock_bid_ask(self, symbol):
            return 49.9, 50.0

    decisions = []
    _paper._owned_share_sales(
        client=Client(), journal=_J("assign-test-account"), account_id="assign-test-account",
        owned_rows=[{"symbol": "SPY", "qty": "100", "market_value": "5000"}],
        now=NOW, submit=False, lifecycle_decisions=decisions, blocked_underlyings={"SPY"},
    )
    (decision,) = decisions
    assert decision["approved"] is False
    assert "legs open" in decision["reason"]
