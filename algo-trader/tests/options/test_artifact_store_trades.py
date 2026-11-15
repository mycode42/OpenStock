"""Per-trade records are stored compressed in SQLite, and a re-run replaces its own trades."""

from options.research.artifact_store import OptionsResearchArtifactStore


def _trade(index: int, pnl: float) -> dict:
    return {
        "strategy": "long_volatility", "underlying": "SPY", "structure_type": "long_call",
        "entry_at": f"2026-10-{index + 1:02d}T20:00:00+00:00", "exit_at": f"2026-10-{index + 3:02d}T20:00:00+00:00",
        "entry_regime": "trending_up", "exit_reason": "profit_target", "pnl": pnl,
        "leg_pnl": [{"symbol": f"THETA:SPY:{index}", "right": "call", "pnl": pnl}], "unallocated_pnl": 0.0,
    }


def test_trades_round_trip_and_a_rerun_replaces_them(tmp_path):
    store = OptionsResearchArtifactStore(tmp_path / "research.sqlite3")
    first = [_trade(0, 120.5), _trade(1, -80.0)]

    assert store.store_trades("run-a", first) == 2
    assert store.load_trades("run-a") == first

    assert store.store_trades("run-a", [_trade(0, 5.0)]) == 1
    assert store.load_trades("run-a") == [_trade(0, 5.0)]
    assert store.load_trades("run-b") == []
