"""Run-log lines written by the daily Alpaca capture job."""

import re

from scripts.options import alpaca_daily_capture as capture


def test_say_appends_timestamped_line_and_prints(tmp_path, capsys):
    log_file = tmp_path / "options-history-capture.log"

    capture._say("Alpaca options daily-close capture ok for 2026-11-06: captured 117 of 117, failed 0.", log_file)
    capture._say("Alpaca options history capture skipped: wait until 2026-11-09T15:45:00-05:00 for the close-side capture window.", log_file)

    lines = log_file.read_text(encoding="utf-8").splitlines()
    assert len(lines) == 2
    assert re.match(r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}-\d{2}:\d{2} Alpaca options daily-close capture ok", lines[0])
    assert lines[1].endswith("wait until 2026-11-09T15:45:00-05:00 for the close-side capture window.")
    assert "captured 117 of 117" in capsys.readouterr().out


def test_say_without_log_file_only_prints(tmp_path, capsys):
    capture._say("Alpaca options history capture skipped: 2026-11-07 is not a market session.")

    assert "not a market session" in capsys.readouterr().out
    assert list(tmp_path.iterdir()) == []


def test_select_contracts_keeps_every_strike_inside_the_dte_window():
    from datetime import date
    from scripts.options import alpaca_daily_capture as capture

    session = date(2026, 11, 10)
    rows = [
        {"expiration_date": "2026-12-18", "strike_price": float(strike), "type": kind}
        for strike in range(50, 900)
        for kind in ("call", "put")
    ] + [{"expiration_date": "2027-06-18", "strike_price": 400.0, "type": "call"}]  # beyond 60 DTE
    selected = capture._select_contracts(rows, spot=755.0, session_date=session)
    assert len(selected) == 2 * 850
    assert {row["expiration_date"] for row in selected} == {"2026-12-18"}


def test_transient_read_timeouts_are_retried_before_an_underlying_fails(monkeypatch):
    import requests

    calls = []

    def flaky_capture(client, symbol, **kwargs):
        calls.append(symbol)
        if len(calls) < 3:
            raise requests.ReadTimeout("read timed out")
        return {"underlying": symbol, "quote_count": 1}

    monkeypatch.setattr(capture, "capture_symbol", flaky_capture)
    monkeypatch.setattr(capture.sleep_time, "sleep", lambda seconds: None)
    result = capture._capture_with_retries(object(), "MSTR")
    assert result["underlying"] == "MSTR"
    assert calls == ["MSTR", "MSTR", "MSTR"]


def test_a_persistent_timeout_is_raised_after_three_attempts(monkeypatch):
    import requests

    monkeypatch.setattr(capture, "capture_symbol", lambda client, symbol, **kwargs: (_ for _ in ()).throw(requests.ReadTimeout("slow")))
    monkeypatch.setattr(capture.sleep_time, "sleep", lambda seconds: None)
    try:
        capture._capture_with_retries(object(), "COIN")
    except requests.ReadTimeout:
        return
    raise AssertionError("expected the timeout to be raised after the last attempt")
