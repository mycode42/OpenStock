"""Who owns what in the shared paper account.

Option contracts belong to the options sleeve. Stock belongs to Equity, except the
shares the options sleeve received through assignment or exercise. Those are recorded
in the options journal's share_ownership stream and are subtracted from Equity's view.
"""

from __future__ import annotations

import os

from options.journal import OptionsJournal
from options.symbols import is_option_row


def shared_account_id() -> str:
    """The one paper account both sleeves trade in, as configured in .env."""
    account_id = os.getenv("ALPACA_EQUITY_ACCOUNT_ID", "").strip()
    if not account_id:
        raise RuntimeError("ALPACA_EQUITY_ACCOUNT_ID is required to read share ownership")
    return account_id


def owned_shares(journal: OptionsJournal) -> dict[str, float]:
    """Signed shares per underlying that the options sleeve holds from assignments and exercises."""
    owned: dict[str, float] = {}
    for row in journal.records("share_ownership"):
        symbol = str(row["underlying"]).upper()
        owned[symbol] = owned.get(symbol, 0.0) + float(row["shares"])
    return {symbol: shares for symbol, shares in owned.items() if abs(shares) > 1e-9}


def _owned_part(owned: float, total: float) -> float:
    """Owned shares, limited to what the broker still holds on the same side.

    If the broker holds fewer shares than the ledger records, the extra shares are
    gone and cannot be attributed, so the ownership is capped rather than negative.
    """
    if owned > 0:
        return min(owned, max(total, 0.0))
    if owned < 0:
        return max(owned, min(total, 0.0))
    return 0.0


def _with_quantity(row: dict, quantity: float, total: float) -> dict:
    result = dict(row)
    if abs(quantity - total) <= 1e-9:
        return result
    scale = quantity / total if total else 0.0
    result["qty"] = str(round(quantity, 6))
    result["market_value"] = float(row.get("market_value") or 0) * scale
    if row.get("cost_basis") is not None:
        result["cost_basis"] = float(row["cost_basis"]) * scale
    return result


def equity_positions(stock_rows: list[dict], *, owned: dict[str, float]) -> list[dict]:
    """Stock rows as Equity sees them: broker quantity less the shares the options sleeve owns."""
    result = []
    for row in stock_rows:
        if is_option_row(row):
            continue
        symbol = str(row.get("symbol") or "").upper()
        total = float(row.get("qty") or 0)
        equity_qty = total - _owned_part(owned.get(symbol, 0.0), total)
        if abs(equity_qty) <= 1e-9:
            continue
        result.append(_with_quantity(row, equity_qty, total))
    return result


def owned_stock_rows(stock_rows: list[dict], *, owned: dict[str, float]) -> list[dict]:
    """Stock rows for the shares the options sleeve owns, valued at the broker's marks."""
    result = []
    for row in stock_rows:
        if is_option_row(row):
            continue
        symbol = str(row.get("symbol") or "").upper()
        total = float(row.get("qty") or 0)
        mine = _owned_part(owned.get(symbol, 0.0), total)
        if abs(mine) <= 1e-9:
            continue
        result.append(_with_quantity(row, mine, total))
    return result


def equity_stock_positions(stock_rows: list[dict], *, account_id: str | None = None) -> list[dict]:
    """Equity's stock view of the shared account, read from the options ownership ledger."""
    journal = OptionsJournal(account_id or shared_account_id())
    return equity_positions(stock_rows, owned=owned_shares(journal))
