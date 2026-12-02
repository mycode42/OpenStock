"""Smart's price-factor tilt and paper-only intraday runner contract."""

import json
from datetime import datetime, timedelta, timezone

import pytest

from smart import config, factors, pullback_candidate, runner
from smart.broker import SmartAlpaca


NOW = datetime(2026, 12, 1, 14, 35, tzinfo=timezone.utc)  # 09:35 New York


def _daily_bars():
    start = datetime(2026, 10, 20, tzinfo=timezone.utc)
    rows = []
    for index in range(30):
        day = start + timedelta(days=index)
        rows.append({"t": day.isoformat(), "h": 134.0, "l": 118.0, "c": 125.0, "v": 1_000_000})
    return rows


def test_factor_composite_remains_a_non_vetoing_size_input():
    assert pullback_candidate.target_deployment_fraction(0.06716417910447758, 0.0) == pytest.approx(0.30)
    assert pullback_candidate.target_deployment_fraction(0.1791044776119403, 1.0) == pytest.approx(0.90)
    assert factors.score([100.0] * 20, [1_000.0] * 20)["composite"] is None


class FakeBroker:
    def __init__(self, *, position=None, open_orders=(), existing=None, market_open=True):
        self.position = position
        self.orders = list(open_orders)
        self.existing = existing or {}
        self.market_open = market_open
        self.submitted = []

    def market_clock(self):
        return {"is_open": self.market_open, "next_close": "2026-12-01T21:00:00Z"}

    def verify_account(self):
        return {"id": "smart-paper", "status": "ACTIVE", "cash": "100000", "equity": "100000", "last_equity": "100000"}

    def bars(self, symbol, *, start, timeframe="1Day", end=None, adjustment="all"):
        if timeframe == "1Day":
            return _daily_bars()
        return [{
            "t": "2026-12-01T14:30:00+00:00",
            "o": 126.0,
            "h": 130.0,
            "l": 120.0,
            "c": 125.0,
            "v": 250_000,
        }]

    def positions(self):
        return [self.position] if self.position else []

    def open_orders(self):
        return self.orders

    def order_by_client_id(self, client_order_id):
        return self.existing.get(client_order_id)

    def bid_ask(self, symbol, *, max_age_seconds=120):
        return 123.5, 123.8

    def submit_order(self, order):
        self.submitted.append(order)
        return {"id": "smart-paper-order", "status": "accepted"}


def test_submitted_run_persists_position_details_for_the_account_view(tmp_path):
    broker = FakeBroker(position={
        "symbol": "SPCX", "qty": "242", "avg_entry_price": "125.00",
        "current_price": "125.00", "market_value": "30250.00",
        "unrealized_pl": "0", "unrealized_plpc": "0",
    })
    state_path = tmp_path / "state.json"

    result = runner.run(submit=True, now=NOW, broker=broker, state_path=state_path)

    state = json.loads(state_path.read_text(encoding="utf-8"))
    assert state["positions"] == [{
        "symbol": "SPCX", "qty": 242.0, "avg_entry_price": 125.0,
        "current_price": 125.0, "market_value": 30250.0,
        "unrealized_pl": 0.0, "unrealized_plpc": 0.0,
    }]
    assert state["positions_as_of"] == result["timestamp"]


def test_runner_sizes_the_first_pullback_from_free_cash_and_only_plans_without_submit(tmp_path):
    broker = FakeBroker()
    result = runner.run(submit=False, now=NOW, broker=broker, state_path=tmp_path / "state.json")

    assert result["signal"] == "h20_pullback_entry"
    assert result["entry"]["drawdown_pct"] == pytest.approx(6.716, abs=0.001)
    assert result["entry"]["target_deployment_pct"] == pytest.approx(30.0)
    assert result["order"]["side"] == "buy"
    assert result["order"]["type"] == "limit"
    assert result["order"]["extended_hours"] is True
    assert float(result["order"]["limit_price"]) == 123.80
    assert int(result["order"]["qty"]) == 242
    assert broker.submitted == []
    assert not (tmp_path / "state.json").exists()


def test_runner_persists_a_submitted_order_and_does_not_duplicate_while_pending(tmp_path):
    path = tmp_path / "state.json"
    broker = FakeBroker()
    result = runner.run(submit=True, now=NOW, broker=broker, state_path=path)
    saved = json.loads(path.read_text())

    assert result["submitted"] is True
    assert saved["strategy"] == config.STRATEGY_ID
    assert saved["pending_order"]["client_order_id"] == result["order"]["client_order_id"]
    again = runner.run(submit=True, now=NOW, broker=broker, state_path=path)
    assert again["submitted"] is False
    assert len(broker.submitted) == 1


def test_runner_sells_the_whole_position_when_opening_spike_touches_five_percent(tmp_path):
    broker = FakeBroker(position={"symbol": "SPCX", "qty": "500", "avg_entry_price": "100"})
    result = runner.run(submit=False, now=NOW, broker=broker, state_path=tmp_path / "state.json")

    assert result["signal"] == "profit_target_5pct"
    assert result["order"]["side"] == "sell"
    assert result["order"]["qty"] == "500"
    assert float(result["order"]["limit_price"]) >= 105.0


def test_runner_does_not_contact_the_account_when_the_market_clock_is_closed(tmp_path):
    broker = FakeBroker(market_open=False)
    result = runner.run(submit=True, now=NOW, broker=broker, state_path=tmp_path / "state.json")

    assert result["market_open"] is False
    assert result["submitted"] is False


def test_the_smart_client_refuses_a_live_endpoint(monkeypatch):
    monkeypatch.setenv("ALPACA_SMART_API_KEY", "k")
    monkeypatch.setenv("ALPACA_SMART_API_SECRET", "s")
    monkeypatch.setenv("ALPACA_SMART_ACCOUNT_ID", "a")
    monkeypatch.setenv("ALPACA_SMART_BASE_URL", "https://api.alpaca.markets/v2")
    with pytest.raises(RuntimeError, match="paper-only"):
        SmartAlpaca()


def test_smart_universe_includes_spcx_and_ant():
    assert config.UNIVERSE == ("SPCX", "ANT")
    assert config.STRATEGY_ID == pullback_candidate.STRATEGY_ID
