"""Sale of shares the options sleeve holds from assignments: orders, fills, and guards."""

from datetime import datetime, timezone

import pytest

from broker.order_guard import check_order
from options import journal as journal_module
from options import paper, sleeve_ledger
from options.journal import OptionsJournal
from options.symbols import is_option_row


ACCOUNT = "shared-sale-account"
NOW = datetime(2026, 11, 18, 15, 0, tzinfo=timezone.utc)


@pytest.fixture(autouse=True)
def _journal_in_tmp(tmp_path, monkeypatch):
    monkeypatch.setattr(journal_module, "DATA_DIR", tmp_path)


class FakeClient:
    account_id = ACCOUNT

    def __init__(self, *, bid=49.90, ask=50.00, orders=(), quote_error=None):
        self.bid, self.ask = bid, ask
        self.orders = list(orders)
        self.quote_error = quote_error
        self.submitted = []

    def stock_orders_since(self, after):
        return list(self.orders)

    def stock_bid_ask(self, symbol):
        if self.quote_error:
            raise self.quote_error
        return self.bid, self.ask

    def submit_order(self, payload, *, multiplier=100.0):
        self.submitted.append((payload, multiplier))
        return {"id": "sale-1", "status": "accepted"}


def _owned(qty):
    return [{"symbol": "SPY", "qty": str(qty), "market_value": str(qty * 50)}]


def _plan(client, owned, *, submit=False, journal=None):
    decisions = []
    paper._owned_share_sales(
        client=client, journal=journal or OptionsJournal(ACCOUNT), account_id=ACCOUNT,
        owned_rows=owned, now=NOW, submit=submit, lifecycle_decisions=decisions,
    )
    return decisions


def test_sleeve_share_sale_orders_are_hidden_from_equity():
    assert is_option_row({"symbol": "SPY", "client_order_id": "optstk-abc"})
    assert not is_option_row({"symbol": "SPY", "client_order_id": "equity-abc"})


def test_a_sale_fill_reduces_owned_shares_and_adds_its_cash(tmp_path):
    journal = OptionsJournal(ACCOUNT)
    journal.append("share_ownership", {"activity_id": "assign-1", "underlying": "SPY", "shares": 100.0, "source": "OPASN"})
    journal.append("orders", {"kind": "owned_share_sale", "status": "submitted", "broker_response": {"id": "sale-1"}})

    class Activities:
        account_id = ACCOUNT

        def activities(self, activity_type, *, after=None):
            if activity_type != "FILL":
                return []
            return [
                {"id": "fill-sale", "order_id": "sale-1", "symbol": "SPY", "side": "sell", "qty": "100",
                 "price": "50.00", "transaction_time": "2026-11-18T15:01:00Z"},
                {"id": "fill-equity", "order_id": "equity-9", "symbol": "SPY", "side": "buy", "qty": "5",
                 "price": "50.00", "transaction_time": "2026-11-18T15:02:00Z"},
            ]

    recorded = sleeve_ledger.sync(Activities(), journal, since=NOW.isoformat())
    assert recorded == 1
    from options.ownership import owned_shares
    assert owned_shares(journal) == {}
    (flow,) = [row for row in journal.records("sleeve_activity") if row["activity_type"] == "SALE"]
    assert flow["cash"] == pytest.approx(5000.0)
    assert sleeve_ledger.filled_by_order(journal) == {"sale-1": 100.0}


def test_selling_owned_shares_limits_below_the_bid_and_stays_a_dry_run_by_default():
    client = FakeClient(bid=49.90, ask=50.00)
    (decision,) = _plan(client, _owned(100))
    assert decision["approved"] and decision["status"] == "dry_run"
    order = decision["order"]
    assert order["side"] == "sell" and order["type"] == "limit" and order["qty"] == "100"
    assert order["client_order_id"].startswith("optstk-")
    assert float(order["limit_price"]) < 49.90
    assert client.submitted == []


def test_submitting_a_sale_uses_a_share_notional_multiplier():
    client = FakeClient()
    journal = OptionsJournal(ACCOUNT)
    (decision,) = _plan(client, _owned(100), submit=True, journal=journal)
    assert decision["status"] == "accepted"
    (payload, multiplier), = client.submitted
    assert multiplier == 1.0
    assert payload["side"] == "sell"
    statuses = [row["status"] for row in journal.records("orders") if row["kind"] == "owned_share_sale"]
    assert statuses == ["submitting", "submitted"]


def test_a_short_position_from_an_assigned_call_is_bought_back_above_the_ask():
    client = FakeClient(bid=49.90, ask=50.00)
    (decision,) = _plan(client, _owned(-100))
    assert decision["side"] == "buy"
    assert float(decision["order"]["limit_price"]) > 50.00


def test_a_second_sale_waits_while_the_first_is_open():
    open_sale = {"id": "sale-1", "symbol": "SPY", "status": "new", "filled_qty": "0", "client_order_id": "optstk-x"}
    (decision,) = _plan(FakeClient(orders=[open_sale]), _owned(100))
    assert decision["approved"] is False
    assert "still open" in decision["reason"]


def test_a_sale_whose_fills_are_not_in_the_ledger_yet_blocks_the_next_one():
    filled = {"id": "sale-1", "symbol": "SPY", "status": "filled", "filled_qty": "40", "client_order_id": "optstk-x"}
    (decision,) = _plan(FakeClient(orders=[filled]), _owned(60))
    assert decision["approved"] is False
    assert "not yet in the sleeve ledger" in decision["reason"]


def test_no_usable_quote_means_no_order():
    client = FakeClient(quote_error=ValueError("stock quote for SPY is stale"))
    (decision,) = _plan(client, _owned(100), submit=True)
    assert decision["approved"] is False
    assert decision["reason"].startswith("no usable quote")
    assert client.submitted == []


def test_the_notional_cap_counts_shares_at_face_value_not_contract_value():
    payload = {"symbol": "SPY", "qty": "1000", "side": "sell", "type": "limit", "limit_price": "100.00", "time_in_force": "day"}
    check_order(payload, multiplier=1.0)
    with pytest.raises(ValueError, match="per-order limit"):
        check_order(payload, multiplier=100.0)
