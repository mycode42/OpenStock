from datetime import date

import requests

from scripts.options import alpaca_equity_history_backfill as backfill


class FakeResponse:
    def __init__(self, payload, status=200):
        self.payload = payload
        self.status_code = status

    def raise_for_status(self):
        if self.status_code >= 400:
            error = requests.HTTPError(f"HTTP {self.status_code}")
            error.response = self
            raise error

    def json(self):
        return self.payload


class FakeSession:
    def __init__(self, responses):
        self.responses = list(responses)
        self.calls = []

    def get(self, url, **kwargs):
        self.calls.append((url, kwargs))
        return self.responses.pop(0)


def test_dashboard_data_client_paginates_with_dashboard_credentials(monkeypatch):
    monkeypatch.setenv("ALPACA_MANUAL_API_KEY", "dashboard-key")
    monkeypatch.setenv("ALPACA_MANUAL_API_SECRET", "dashboard-secret")
    session = FakeSession([
        FakeResponse({"bars": [{"t": "2026-01-02T00:00:00Z"}], "next_page_token": "next"}),
        FakeResponse({"bars": [{"t": "2026-01-05T00:00:00Z"}], "next_page_token": None}),
    ])

    bars = backfill.DashboardAlpacaDataClient(session).stock_bars(
        "aapl", start=date(2026, 1, 1), end=date(2026, 1, 6), feed="iex",
    )

    assert len(bars) == 2
    first = session.calls[0]
    second = session.calls[1]
    assert first[0].endswith("/v2/stocks/AAPL/bars")
    assert first[1]["headers"]["APCA-API-KEY-ID"] == "dashboard-key"
    assert first[1]["headers"]["APCA-API-SECRET-KEY"] == "dashboard-secret"
    assert first[1]["params"]["feed"] == "iex"
    assert second[1]["params"]["page_token"] == "next"


def test_sip_access_denial_falls_back_to_iex_without_a_trading_client():
    class Client:
        def __init__(self):
            self.feeds = []

        def stock_bars(self, _symbol, **kwargs):
            self.feeds.append(kwargs["feed"])
            if kwargs["feed"] == "sip":
                response = FakeResponse({}, status=403)
                error = requests.HTTPError("forbidden")
                error.response = response
                raise error
            return [{"t": "2026-01-02T00:00:00Z"}]

    client = Client()
    bars, feed = backfill._fetch_bars(
        client, "AAPL", start=date(2026, 1, 1), end=date(2026, 1, 2),
        feed="sip", adjustment="raw",
    )

    assert feed == "iex"
    assert client.feeds == ["sip", "iex"]
    assert len(bars) == 1
