"""A session's selector decisions are stored once as point-in-time membership, and a stored session is left alone."""

import options.research.universe_selection as us


class _Store:
    def __init__(self, stored=False):
        self.stored = stored
        self.written = []

    def membership_session_stored(self, session, rules_sha256):
        return self.stored

    def write_membership_rows(self, rows):
        self.written.extend(rows)
        return len(rows)


def _metrics():
    return [
        {"ticker": "NVDA", "hard_eligible": True, "hard_reasons": []},
        {"ticker": "KO", "hard_eligible": True, "hard_reasons": []},
        {"ticker": "XYZ", "hard_eligible": False, "hard_reasons": ["too_thin"]},
    ]


def test_session_rows_follow_the_selector_decisions_and_rank(monkeypatch):
    monkeypatch.setattr(us, "_bucket_for", lambda symbol, rules, universe: "bucket")
    store = _Store()
    selected = [{"ticker": "NVDA"}]

    written = us._record_membership_session(
        store, session="2026-11-13", raw_metrics=_metrics(), selected=selected, rules={}, universe_payload={},
    )

    assert written == 3
    by_ticker = {row[1]: row for row in store.written}
    assert by_ticker["NVDA"][3:6] == (1, 1, 1)
    assert by_ticker["KO"][3:6] == (1, 0, None)
    assert by_ticker["XYZ"][3:5] == (0, 0)
    assert by_ticker["XYZ"][7] == "too_thin"
    assert {row[0] for row in store.written} == {"2026-11-13"}


def test_a_stored_session_is_not_written_again(monkeypatch):
    monkeypatch.setattr(us, "_bucket_for", lambda symbol, rules, universe: "bucket")
    store = _Store(stored=True)

    written = us._record_membership_session(
        store, session="2026-11-13", raw_metrics=_metrics(), selected=[], rules={}, universe_payload={},
    )

    assert written == 0
    assert store.written == []
