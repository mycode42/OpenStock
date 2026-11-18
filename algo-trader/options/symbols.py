"""OCC option-symbol parsing for broker positions and audit logs."""

from __future__ import annotations

from datetime import date
import re

from options.models import OptionContract


_OCC = re.compile(r"^(?P<root>[A-Z0-9.]{1,6})(?P<expiry>\d{6})(?P<right>[CP])(?P<strike>\d{8})$")


def parse_occ_symbol(symbol: str, *, multiplier: int = 100, exercise_style: str = "american") -> OptionContract:
    """Parse standard OCC root + YYMMDD + right + strike/1000 notation."""
    normalized = symbol.strip().upper().replace(" ", "")
    match = _OCC.fullmatch(normalized)
    if not match:
        raise ValueError(f"not an OCC option symbol: {symbol!r}")
    raw = match.group("expiry")
    expiration = date(2000 + int(raw[:2]), int(raw[2:4]), int(raw[4:6]))
    root = match.group("root").rstrip()
    return OptionContract(
        symbol=normalized,
        underlying=root,
        expiration=expiration,
        right="call" if match.group("right") == "C" else "put",
        strike=int(match.group("strike")) / 1000.0,
        multiplier=multiplier,
        exercise_style=exercise_style,
    )


# Client-order-id prefixes the options sleeve uses for its orders. optx- closes option structures;
# optstk- sells or buys back shares the sleeve holds from assignments. Equity never sees either.
OPTIONS_CLIENT_ID_PREFIXES = ("optx-", "optstk-")


def is_option_row(row: dict) -> bool:
    """True for a broker position or order that belongs to the options sleeve.

    Alpaca tags option contracts with asset_class us_option, and multi-leg
    option orders carry order_class mleg. The OCC symbol shape is the fallback.
    Orders the sleeve placed in shares carry an options client id prefix.
    """
    if str(row.get("asset_class") or "").lower() == "us_option":
        return True
    if str(row.get("order_class") or "").lower() == "mleg":
        return True
    if str(row.get("client_order_id") or "").startswith(OPTIONS_CLIENT_ID_PREFIXES):
        return True
    return bool(_OCC.fullmatch(str(row.get("symbol") or "").strip().upper()))


__all__ = ["OPTIONS_CLIENT_ID_PREFIXES", "is_option_row", "parse_occ_symbol"]
