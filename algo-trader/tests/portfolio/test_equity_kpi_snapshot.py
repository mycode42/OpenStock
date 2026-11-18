from datetime import datetime, timezone

from portfolio import daemon


def test_equity_snapshot_treats_cash_proxy_as_free_cash(monkeypatch):
    captured = {}

    def fake_take_snapshot(**kwargs):
        captured.update(kwargs["portfolio_data"])
        return {"timestamp": "test", "equity": kwargs["portfolio_data"]["equity"]}

    class Broker:
        def all_positions(self):
            return [
                {"symbol": "SGOV", "market_value": "20000"},
                {"symbol": "AAPL", "market_value": "70000"},
            ]

    monkeypatch.setattr(daemon, "take_snapshot", fake_take_snapshot)
    monkeypatch.setattr(daemon, "is_cash_proxy", lambda symbol: str(symbol).upper() == "SGOV")

    captured_ok = daemon._capture_equity_snapshot(
        "intraday",
        datetime(2026, 11, 16, 9, 0, tzinfo=timezone.utc),
        {"id": "paper-account", "equity": "100000", "cash": "10000", "last_equity": "99000"},
        Broker(),
    )

    assert captured_ok is True
    assert captured["equity"] == 100000.0
    assert captured["cash"] == 30000.0
    assert captured["invested"] == 70000.0
    assert captured["position_count"] == 1
