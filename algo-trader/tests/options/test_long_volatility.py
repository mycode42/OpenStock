"""The long-volatility sleeve can trade a single bought call in trending-up regimes only."""

from datetime import date, datetime, timezone
from types import SimpleNamespace

from options.models import GreeksSnapshot, OptionContract, OptionLeg
from options.structures import long_call
from strategies.options.long_volatility import LongVolatilitySleeve


def _call_leg(strike: float = 500.0, ask: float = 4.0) -> OptionLeg:
    contract = OptionContract(
        symbol=f"THETA:SPY:20270115:C:{strike:g}", underlying="SPY",
        expiration=date(2027, 1, 15), right="call", strike=strike, open_interest=1000,
    )
    greeks = GreeksSnapshot(delta=0.25, observed_at=datetime(2026, 11, 13, 20, tzinfo=timezone.utc))
    return OptionLeg(contract, "buy", bid=ask - 0.1, ask=ask, greeks=greeks)


def _context(regime: str, state: str = "volatile"):
    return SimpleNamespace(regime=regime, volatility_state=state)


def test_long_call_is_a_single_bought_call_with_the_premium_at_risk():
    structure = long_call(_call_leg(ask=4.0), name="test")

    assert structure.structure_type == "long_call"
    assert [leg.side for leg in structure.legs] == ["buy"]
    assert structure.risk.defined_risk
    assert structure.risk.premium_at_risk == 3.95 * 100  # priced at the bid-ask midpoint, as the strangle builder does


def test_call_only_regimes_limit_activation_to_trending_up():
    sleeve = LongVolatilitySleeve({"call_only_regimes": ["trending_up"], "allowed_regimes": ["volatile"]})

    assert sleeve._activation(_context("trending_up"))[0] is True
    assert sleeve._activation(_context("range_bound"))[0] is False
    assert sleeve._activation(_context("trending_down"))[0] is False


def test_without_call_only_regimes_activation_is_unchanged():
    sleeve = LongVolatilitySleeve({"allowed_regimes": ["volatile"]})

    assert sleeve._activation(_context("range_bound"))[0] is True
    assert sleeve._activation(_context("trending_down"))[0] is True
