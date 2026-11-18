"""Options sleeve and Equity share one paper account: ownership, guard, and cash reserve."""

import json
from datetime import datetime, timezone

import pytest

from broker import algo as algo_broker
from broker import options as options_broker
from execution import risk_account
from options import config as options_config
from options.symbols import is_option_row


SHARED_ID = "shared-paper-account"
OPTION_ROW = {"symbol": "AAPL261120C00100000", "asset_class": "us_option"}
STOCK_ROW = {"symbol": "SPY", "asset_class": "us_equity", "qty": "10", "market_value": "5000"}


class _Response:
    def __init__(self, payload):
        self._payload = payload

    def raise_for_status(self):
        return None

    def json(self):
        return self._payload


class _Session:
    def __init__(self, payload):
        self.payload = payload

    def get(self, url, **kwargs):
        return _Response(self.payload)


def _equity_env(monkeypatch, account_id=SHARED_ID):
    monkeypatch.setenv("ALPACA_EQUITY_API_KEY", "key")
    monkeypatch.setenv("ALPACA_EQUITY_API_SECRET", "secret")
    monkeypatch.setenv("ALPACA_EQUITY_ACCOUNT_ID", account_id)


def _options_env(monkeypatch, account_id=SHARED_ID, equity_id=SHARED_ID):
    monkeypatch.setenv("ALPACA_OPTIONS_API_KEY", "key")
    monkeypatch.setenv("ALPACA_OPTIONS_API_SECRET", "secret")
    monkeypatch.setenv("ALPACA_OPTIONS_ACCOUNT_ID", account_id)
    monkeypatch.setenv("ALPACA_EQUITY_ACCOUNT_ID", equity_id)


def test_is_option_row_recognises_tagged_and_occ_rows():
    assert is_option_row(OPTION_ROW)
    assert is_option_row({"symbol": "AAPL261120C00100000"})
    assert is_option_row({"symbol": "", "order_class": "mleg"})
    assert not is_option_row(STOCK_ROW)
    assert not is_option_row({"symbol": "SGOV", "asset_class": "us_equity"})


def test_equity_client_hides_option_positions_and_orders(monkeypatch):
    _equity_env(monkeypatch)
    session = _Session([OPTION_ROW, STOCK_ROW])
    client = algo_broker.AlgoAlpaca(session=session)
    assert client.positions() == [STOCK_ROW]

    session.payload = [{"symbol": "AAPL261120C00100000", "asset_class": "us_option"}, {"symbol": "MSFT", "asset_class": "us_equity"}]
    assert [row["symbol"] for row in client.orders("open")] == ["MSFT"]


def test_options_client_positions_are_option_contracts_only(monkeypatch):
    _options_env(monkeypatch)
    client = options_broker.OptionsPaperClient(session=_Session([OPTION_ROW, STOCK_ROW]))
    client.account_id = SHARED_ID
    assert client.positions() == [OPTION_ROW]


def test_options_guard_requires_the_equity_account(monkeypatch):
    _options_env(monkeypatch, account_id="other-account", equity_id=SHARED_ID)
    with pytest.raises(options_broker.OptionsAccountMismatchError):
        options_broker.OptionsPaperClient(session=_Session([]))

    _options_env(monkeypatch, account_id=SHARED_ID, equity_id=SHARED_ID)
    options_broker.OptionsPaperClient(session=_Session([]))


def test_options_client_falls_back_to_the_equity_credentials(monkeypatch):
    for name in ("ALPACA_OPTIONS_API_KEY", "ALPACA_OPTIONS_API_SECRET", "ALPACA_OPTIONS_ACCOUNT_ID"):
        monkeypatch.delenv(name, raising=False)
    _equity_env(monkeypatch, account_id=SHARED_ID)
    client = options_broker.OptionsPaperClient(session=_Session([]))
    assert client.account_id == SHARED_ID and client.key == "key"


def test_sleeve_share_and_defined_loss_budget_defaults():
    config = options_config.load_options_config()
    assert config["sleeve"]["account_share"] == pytest.approx(0.3)
    assert config["risk"]["max_total_defined_risk_pct"] == pytest.approx(0.8)


@pytest.mark.parametrize("share", [0, -0.1, 1.5])
def test_sleeve_share_must_be_a_fraction_of_the_account(tmp_path, share):
    override = tmp_path / "options.json"
    override.write_text(json.dumps({"sleeve": {"account_share": share}}))
    with pytest.raises(ValueError, match="sleeve.account_share"):
        options_config.load_options_config(override)


def _snapshot(path, *, account_id=SHARED_ID, max_loss=0.0, sleeve_equity=30000.0):
    path.write_text(json.dumps({
        "schema_version": 1,
        "account_id": account_id,
        "snapshot_at": datetime(2026, 11, 18, 15, 0, tzinfo=timezone.utc).isoformat(),
        "summary": {"data_quality": [], "max_loss_at_risk": max_loss, "options_equity": sleeve_equity},
    }))


def test_cash_reserve_is_budget_less_committed_defined_loss(tmp_path, monkeypatch):
    path = tmp_path / "risk_snapshot.json"
    _snapshot(path, max_loss=4000.0)
    monkeypatch.setattr(risk_account, "RISK_SNAPSHOT_PATH", path)
    # The sleeve's equity is 30,000 and 4,000 of defined loss is already committed, so 26,000 stays held back.
    assert risk_account._options_cash_reserve(100000.0, SHARED_ID) == pytest.approx(26000.0)


def test_cash_reserve_never_goes_negative(tmp_path, monkeypatch):
    path = tmp_path / "risk_snapshot.json"
    _snapshot(path, max_loss=50000.0, sleeve_equity=30000.0)
    monkeypatch.setattr(risk_account, "RISK_SNAPSHOT_PATH", path)
    assert risk_account._options_cash_reserve(100000.0, SHARED_ID) == 0.0


@pytest.mark.parametrize("writer", ["missing", "foreign", "garbage"])
def test_unusable_snapshot_holds_the_whole_budget(tmp_path, monkeypatch, writer):
    path = tmp_path / "risk_snapshot.json"
    if writer == "foreign":
        _snapshot(path, account_id="someone-else", max_loss=0.0)
    elif writer == "garbage":
        path.write_text("{not json")
    monkeypatch.setattr(risk_account, "RISK_SNAPSHOT_PATH", path)
    assert risk_account._options_cash_reserve(100000.0, SHARED_ID) == pytest.approx(30000.0)
