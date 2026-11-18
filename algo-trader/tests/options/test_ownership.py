"""Share ownership in the shared paper account: Equity sees only the shares Equity owns."""

import pytest

from options import journal as journal_module
from options.journal import OptionsJournal
from options.ownership import equity_positions, equity_stock_positions, owned_shares, owned_stock_rows


ACCOUNT = "shared-test-account"


def _stock(symbol, qty, market_value):
    return {"symbol": symbol, "asset_class": "us_equity", "qty": str(qty), "market_value": str(market_value)}


def test_equity_sees_the_broker_quantity_less_the_options_owned_shares():
    rows = [_stock("SPY", 150, 15000)]
    view = equity_positions(rows, owned={"SPY": 100.0})
    assert len(view) == 1
    assert float(view[0]["qty"]) == pytest.approx(50)
    assert float(view[0]["market_value"]) == pytest.approx(5000)


def test_fully_owned_shares_disappear_from_equity_and_appear_in_the_options_view():
    rows = [_stock("SPY", 100, 10000)]
    assert equity_positions(rows, owned={"SPY": 100.0}) == []
    owned = owned_stock_rows(rows, owned={"SPY": 100.0})
    assert [row["symbol"] for row in owned] == ["SPY"]
    assert float(owned[0]["market_value"]) == pytest.approx(10000)


def test_ownership_never_exceeds_what_the_broker_still_holds():
    rows = [_stock("SPY", 60, 6000)]
    # The ledger says 100 shares, but the broker only holds 60: the extra 40 are gone, not Equity's.
    assert equity_positions(rows, owned={"SPY": 100.0}) == []
    assert float(owned_stock_rows(rows, owned={"SPY": 100.0})[0]["qty"]) == pytest.approx(60)


def test_option_rows_are_never_equity_stock():
    rows = [
        {"symbol": "SPY261120C00500000", "asset_class": "us_option", "qty": "1", "market_value": "100"},
        _stock("SPY", 10, 1000),
    ]
    assert [row["symbol"] for row in equity_positions(rows, owned={})] == ["SPY"]


def test_owned_shares_sum_the_ledger_and_drop_zero_balances(tmp_path, monkeypatch):
    monkeypatch.setattr(journal_module, "DATA_DIR", tmp_path)
    journal = OptionsJournal(ACCOUNT)
    journal.append("share_ownership", {"activity_id": "a1", "underlying": "spy", "shares": 100.0})
    journal.append("share_ownership", {"activity_id": "a2", "underlying": "SPY", "shares": -100.0})
    journal.append("share_ownership", {"activity_id": "a3", "underlying": "QQQ", "shares": 50.0})
    assert owned_shares(journal) == {"QQQ": 50.0}


def test_equity_stock_view_reads_the_shared_account_ledger(tmp_path, monkeypatch):
    monkeypatch.setattr(journal_module, "DATA_DIR", tmp_path)
    OptionsJournal(ACCOUNT).append("share_ownership", {"activity_id": "a1", "underlying": "SPY", "shares": 100.0})
    view = equity_stock_positions([_stock("SPY", 100, 10000), _stock("MSFT", 5, 2000)], account_id=ACCOUNT)
    assert [row["symbol"] for row in view] == ["MSFT"]
