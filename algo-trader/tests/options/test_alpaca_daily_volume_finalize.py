from datetime import date

import pytest

from broker.options import DATA_BASE, OptionsPaperClient
from options.research.history_store import OptionsHistoryStore
from scripts.options import alpaca_daily_volume_finalize as finalize


SESSION = date(2026, 12, 17)


def _snapshot() -> dict:
    contracts = []
    for index, symbol in enumerate(("XYZ261224C00100000", "XYZ261224P00100000", "XYZ270115C00110000")):
        contracts.append({
            "symbol": symbol,
            "underlying_symbol": "XYZ",
            "expiration_date": "2026-12-24" if index < 2 else "2027-01-15",
            "type": "call" if index != 1 else "put",
            "strike_price": 100 + (10 if index == 2 else 0),
            "size": 100,
            "style": "american",
            "tradable": True,
            "open_interest": 100 + index,
            "volume": None if index == 2 else 3,
            "bid": 1.0,
            "ask": 1.1,
            "quote_at": "2026-12-17T15:45:00-05:00",
        })
    return {
        "underlying": "XYZ",
        "spot": 100.0,
        "underlying_close": 100.0,
        "as_of": "2026-12-17T15:45:00-05:00",
        "snapshot_phase": "daily_close",
        "feed": "alpaca_opra_daily_close",
        "contracts": contracts,
    }


class FakeBarsClient:
    def __init__(self, *, no_bars=False):
        self.calls = []
        self.no_bars = no_bars

    def option_daily_bars(self, symbols, *, start, end):
        self.calls.append((symbols, start, end))
        if self.no_bars:
            return {}
        return {
            symbols[0]: [{"t": "2026-12-17T05:00:00Z", "v": 25}],
            symbols[1]: [{"t": "2026-12-17T05:00:00Z", "v": 0}],
        }


def test_option_daily_bars_follows_pages_and_validates_symbol_limit():
    client = object.__new__(OptionsPaperClient)
    calls = []

    def get(base, path, *, params):
        calls.append((base, path, dict(params)))
        if len(calls) == 1:
            return {
                "bars": {"XYZ261224C00100000": [{"t": "2026-12-17T05:00:00Z", "v": 4}]},
                "next_page_token": "next-page",
            }
        return {
            "bars": {"XYZ261224P00100000": [{"t": "2026-12-17T05:00:00Z", "v": 6}]},
            "next_page_token": None,
        }

    client._get = get
    result = client.option_daily_bars(
        ["XYZ261224C00100000", "XYZ261224P00100000"], start=SESSION, end=SESSION,
    )

    assert set(result) == {"XYZ261224C00100000", "XYZ261224P00100000"}
    assert len(calls) == 2
    assert calls[0][0] == DATA_BASE
    assert calls[0][1] == "v1beta1/options/bars"
    assert calls[1][2]["page_token"] == "next-page"
    with pytest.raises(ValueError, match="at most 100"):
        client.option_daily_bars([f"C{i}" for i in range(101)], start=SESSION, end=SESSION)
    assert finalize._as_int("4.0") == 4
    assert finalize._as_int("4.2") is None
    assert finalize._as_int(True) is None


def test_volume_finalize_replaces_intraday_volume_and_checkpoints(tmp_path):
    store = OptionsHistoryStore(tmp_path / "history.sqlite3")
    store.write_snapshots("XYZ", "alpaca", [_snapshot()], replace_source=False)
    target = store.pending_alpaca_volume_snapshots(
        start_date=SESSION.isoformat(), end_date=SESSION.isoformat(),
    )[0]
    client = FakeBarsClient()

    result = finalize._finalize_snapshot(client, store, target)

    assert result["contract_count"] == 3
    assert result["bars_found"] == 2
    assert result["zero_filled"] == 1
    assert result["option_volume_coverage"] == 1.0
    assert len(client.calls) == 1
    assert store.pending_alpaca_volume_snapshots(
        start_date=SESSION.isoformat(), end_date=SESSION.isoformat(),
    ) == []
    with store._connect() as connection:
        values = connection.execute(
            "SELECT contract_symbol, volume FROM options_history_contract WHERE snapshot_id=? ORDER BY contract_symbol",
            (target["snapshot_id"],),
        ).fetchall()
        liquidity = connection.execute(
            "SELECT option_volume_60d, option_volume_coverage FROM options_history_liquidity WHERE snapshot_id=?",
            (target["snapshot_id"],),
        ).fetchone()
    assert [row[1] for row in values] == [25, 0, 0]
    assert tuple(liquidity) == (25, 1.0)


def test_no_daily_bars_does_not_mark_snapshot_finalized(tmp_path):
    store = OptionsHistoryStore(tmp_path / "history.sqlite3")
    store.write_snapshots("XYZ", "alpaca", [_snapshot()], replace_source=False)
    target = store.pending_alpaca_volume_snapshots(
        start_date=SESSION.isoformat(), end_date=SESSION.isoformat(),
    )[0]

    with pytest.raises(RuntimeError, match="no option daily bars"):
        finalize._finalize_snapshot(FakeBarsClient(no_bars=True), store, target)

    assert len(store.pending_alpaca_volume_snapshots(
        start_date=SESSION.isoformat(), end_date=SESSION.isoformat(),
    )) == 1
