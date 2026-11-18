"""Smart sleeve: per-name factor scores, hysteresis, and the daily runner against a fake paper broker."""

import json
import random
from datetime import datetime, timedelta, timezone

import pytest

from smart import config, factors, runner, strategy
from smart.broker import SmartAlpaca


NOW = datetime(2026, 11, 18, 21, 30, tzinfo=timezone.utc)  # 16:30 New York: today's bar is complete


def _series(n, *, drift=0.002, noise=0.004):
    """A flat, noisy history of 200 sessions, then `n - 200` sessions with the given drift and the same noise."""
    rng = random.Random(7)
    closes, volumes = [], []
    price = 100.0
    for i in range(n):
        step_drift = 0.0 if i < 200 else drift
        price *= 1 + step_drift + rng.uniform(-noise, noise)
        closes.append(price)
        volumes.append(1_000_000.0)
    return closes, volumes


def _bars(closes, volumes, end=datetime(2026, 11, 17, tzinfo=timezone.utc)):
    total = len(closes)
    return [
        {"t": (end - timedelta(days=total - 1 - i)).isoformat(), "c": c, "v": v}
        for i, (c, v) in enumerate(zip(closes, volumes))
    ]


def test_a_name_that_has_turned_up_scores_high_on_its_own_history():
    closes, volumes = _series(260, drift=0.01)
    scored = factors.score(closes, volumes)
    assert scored["composite"] is not None and scored["composite"] > config.ENTER_SCORE
    assert "momentum_1m" in scored["percentiles"]


def test_a_name_that_has_turned_down_scores_low_on_its_own_history():
    closes, volumes = _series(260, drift=-0.01)
    scored = factors.score(closes, volumes)
    assert scored["composite"] is not None and scored["composite"] < config.EXIT_SCORE


def test_too_little_history_gives_no_score():
    closes, volumes = _series(20)
    scored = factors.score(closes, volumes)
    assert scored["composite"] is None
    assert scored["reason"] == "not enough factor history"


def test_momentum_six_months_waits_for_its_lookback_plus_history():
    closes, volumes = _series(140)
    assert "momentum_6m" not in factors.score(closes, volumes)["percentiles"]
    closes, volumes = _series(260)
    assert "momentum_6m" in factors.score(closes, volumes)["percentiles"]


def test_hysteresis_enters_above_the_enter_score_and_leaves_only_below_the_exit_score():
    assert strategy.next_state(strategy.FLAT, config.ENTER_SCORE) == strategy.LONG
    assert strategy.next_state(strategy.FLAT, config.ENTER_SCORE - 0.01) == strategy.FLAT
    middle = (config.ENTER_SCORE + config.EXIT_SCORE) / 2
    assert strategy.next_state(strategy.LONG, middle) == strategy.LONG
    assert strategy.next_state(strategy.LONG, config.EXIT_SCORE - 0.01) == strategy.FLAT
    assert strategy.next_state(strategy.LONG, None) == strategy.LONG


class FakeBroker:
    def __init__(self, closes, volumes, *, bid=99.0, ask=100.0, equity=100_000.0, holdings=0.0, open_orders=(), existing=None):
        self.account = {"id": "smart-acct", "equity": str(equity), "last_equity": str(equity), "status": "ACTIVE"}
        self._bars = _bars(closes, volumes)
        self._holdings = holdings
        self._open = list(open_orders)
        self._existing = existing or {}
        self.bid, self.ask = bid, ask
        self.submitted = []

    def verify_account(self):
        return self.account

    def bars(self, symbol, *, start):
        return self._bars

    def positions(self):
        return [{"symbol": "SPCX", "qty": str(self._holdings), "market_value": str(self._holdings * self.ask)}] if self._holdings else []

    def open_orders(self):
        return self._open

    def order_by_client_id(self, client_order_id):
        return self._existing.get(client_order_id)

    def bid_ask(self, symbol):
        return self.bid, self.ask

    def submit_order(self, payload):
        self.submitted.append(payload)
        return {"id": "smart-order-1", "status": "accepted"}


def _rising():
    return _series(260, drift=0.01)


def _falling():
    return _series(260, drift=-0.01)


def test_a_rising_name_buys_at_a_limit_just_above_the_ask(tmp_path):
    closes, volumes = _rising()
    broker = FakeBroker(closes, volumes)
    result = runner.run(submit=False, now=NOW, broker=broker, state_path=tmp_path / "state.json")
    assert result["decision"]["state"] == strategy.LONG
    order = result["order"]
    assert order["side"] == "buy" and order["type"] == "limit" and order["time_in_force"] == "day"
    assert float(order["limit_price"]) > 100.0
    assert int(order["qty"]) == int(100_000 * config.TARGET_WEIGHT // closes[-1])
    assert broker.submitted == [] and result["submitted"] is False


def test_submit_places_exactly_one_order_and_records_state(tmp_path):
    closes, volumes = _rising()
    broker = FakeBroker(closes, volumes)
    result = runner.run(submit=True, now=NOW, broker=broker, state_path=tmp_path / "state.json")
    assert result["submitted"] is True and len(broker.submitted) == 1
    saved = json.loads((tmp_path / "state.json").read_text())
    assert saved["state"] == strategy.LONG
    assert saved["decisions"][-1]["submitted"] is True


def test_a_second_run_on_the_same_day_does_not_order_twice(tmp_path):
    closes, volumes = _rising()
    first = FakeBroker(closes, volumes)
    result = runner.run(submit=True, now=NOW, broker=first, state_path=tmp_path / "state.json")
    client_id = result["order"]["client_order_id"]
    again = FakeBroker(closes, volumes, existing={client_id: {"id": "smart-order-1"}})
    second = runner.run(submit=True, now=NOW, broker=again, state_path=tmp_path / "state.json")
    assert second["submitted"] is False and second["note"] == "today's order already exists"
    assert again.submitted == []


def test_an_open_smart_order_blocks_a_new_one(tmp_path):
    closes, volumes = _rising()
    broker = FakeBroker(closes, volumes, open_orders=[{"symbol": "SPCX", "status": "new"}])
    result = runner.run(submit=True, now=NOW, broker=broker, state_path=tmp_path / "state.json")
    assert result["order"] is None and result["note"] == "an earlier Smart order is still open"


def test_a_flat_signal_with_no_position_does_nothing(tmp_path):
    closes, volumes = _falling()
    broker = FakeBroker(closes, volumes)
    result = runner.run(submit=True, now=NOW, broker=broker, state_path=tmp_path / "state.json")
    assert result["decision"]["state"] == strategy.FLAT
    assert result["order"] is None and broker.submitted == []


def test_leaving_a_long_position_sells_it(tmp_path):
    closes, volumes = _falling()
    broker = FakeBroker(closes, volumes, holdings=500.0)
    (tmp_path / "state.json").write_text(json.dumps({"state": strategy.LONG, "decisions": []}))
    result = runner.run(submit=False, now=NOW, broker=broker, state_path=tmp_path / "state.json")
    assert result["order"]["side"] == "sell" and result["order"]["qty"] == "500"
    assert float(result["order"]["limit_price"]) < 99.0


def test_the_smart_client_refuses_a_live_endpoint(monkeypatch):
    monkeypatch.setenv("ALPACA_SMART_API_KEY", "k")
    monkeypatch.setenv("ALPACA_SMART_API_SECRET", "s")
    monkeypatch.setenv("ALPACA_SMART_ACCOUNT_ID", "a")
    monkeypatch.setenv("ALPACA_SMART_BASE_URL", "https://api.alpaca.markets/v2")
    with pytest.raises(RuntimeError, match="paper-only"):
        SmartAlpaca()


def test_the_universe_is_fixed_to_spcx():
    assert config.UNIVERSE == ("SPCX",)
