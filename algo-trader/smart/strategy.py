"""The per-name decision: long or flat, with hysteresis so the book does not flip on every bar."""

from __future__ import annotations

from smart import config, factors

FLAT = "flat"
LONG = "long"


def next_state(current: str, composite: float | None) -> str:
    """Long above the enter score, flat below the exit score, and unchanged in between or without a score."""
    if composite is None:
        return current
    if current == FLAT and composite >= config.ENTER_SCORE:
        return LONG
    if current == LONG and composite < config.EXIT_SCORE:
        return FLAT
    return current


def decide(current: str, closes: list[float], volumes: list[float]) -> dict:
    """The score for the latest completed bar and the state it leads to."""
    scored = factors.score(closes, volumes)
    state = next_state(current, scored["composite"])
    return {
        "previous_state": current,
        "state": state,
        "composite": scored["composite"],
        "percentiles": scored["percentiles"],
        "reason": scored["reason"],
    }
