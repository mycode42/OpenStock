"""P&L ledger for the options sleeve inside the shared paper account.

The sleeve's equity is its base plus its own P&L. P&L is the change in the market value
of its option contracts and owned shares since the ledger opened, plus the cash its
trades, assignments, and exercises produced. Equity trades, deposits, and account fees
are not part of it.

Broker activity is read once per id into the sleeve_activity and share_ownership streams,
so a restart or a repeated cycle never counts an activity twice.
"""

from __future__ import annotations

from datetime import datetime

from options.journal import OptionsJournal
from options.ownership import owned_shares, owned_stock_rows
from options.symbols import is_option_row, parse_occ_symbol


# FILL: option trades. OPASN: a short option was assigned. OPEXC: a long option was exercised.
# Expiry removes a worthless contract without a cash flow, so it needs no activity row.
ACTIVITY_TYPES = ("FILL", "OPASN", "OPEXC")
SHARE_SALE_KIND = "owned_share_sale"


def _activity_flow(activity_type: str, activity: dict) -> dict | None:
    """Cash and share effect of one option activity, or None if it is not an option activity."""
    symbol = str(activity.get("symbol") or "").upper()
    if not is_option_row({"symbol": symbol}):
        return None
    contract = parse_occ_symbol(symbol)
    quantity = abs(float(activity.get("qty") or 0))
    price = float(activity.get("price") or 0)
    shares = 0.0
    if activity_type == "FILL":
        sign = -1.0 if str(activity.get("side") or "").lower() == "buy" else 1.0
        cash = sign * price * quantity * contract.multiplier
    else:
        # Assignment of a short leg delivers the shares at the strike. Exercise of a long leg
        # does the same for the holder, so the signs differ by which leg was on the other side.
        delivered = quantity * contract.multiplier
        short_leg = activity_type == "OPASN"
        call = contract.right == "call"
        # Short call assigned: shares leave at the strike. Long call exercised: shares arrive.
        shares = (-delivered if call else delivered) if short_leg else (delivered if call else -delivered)
        cash = -shares * contract.strike
    return {
        "symbol": symbol,
        "underlying": contract.underlying,
        "activity_type": activity_type,
        "cash": cash,
        "shares": shares,
        "at": str(activity.get("transaction_time") or activity.get("date") or ""),
    }


def sale_order_ids(journal: OptionsJournal) -> set[str]:
    """Broker ids of the share-sale orders the sleeve submitted."""
    return {
        str(row["broker_response"]["id"])
        for row in journal.records("orders")
        if row.get("kind") == SHARE_SALE_KIND and (row.get("broker_response") or {}).get("id")
    }


def filled_by_order(journal: OptionsJournal) -> dict[str, float]:
    """Shares the ledger has recorded as filled, per sale order id."""
    filled: dict[str, float] = {}
    for row in journal.records("sleeve_activity"):
        if row.get("activity_type") == "SALE" and row.get("order_id"):
            filled[str(row["order_id"])] = filled.get(str(row["order_id"]), 0.0) + abs(float(row["shares"]))
    return filled


def _sale_flow(activity: dict, sale_ids: set[str]) -> dict | None:
    """Cash and share effect of a fill on one of the sleeve's share-sale orders, else None."""
    if str(activity.get("order_id") or "") not in sale_ids:
        return None
    symbol = str(activity.get("symbol") or "").upper()
    quantity = abs(float(activity.get("qty") or 0))
    price = float(activity.get("price") or 0)
    selling = str(activity.get("side") or "").lower() == "sell"
    return {
        "symbol": symbol,
        "underlying": symbol,
        "activity_type": "SALE",
        "order_id": str(activity.get("order_id")),
        # Selling gives shares away for cash; buying back takes shares in for cash.
        "cash": price * quantity if selling else -price * quantity,
        "shares": -quantity if selling else quantity,
        "at": str(activity.get("transaction_time") or ""),
    }


def sync(client, journal: OptionsJournal, *, since: str) -> int:
    """Record every new sleeve activity since the ledger opened. Returns the number recorded."""
    seen = {row["activity_id"] for row in journal.records("sleeve_activity")}
    sale_ids = sale_order_ids(journal)
    recorded = 0
    for activity_type in ACTIVITY_TYPES:
        for activity in client.activities(activity_type, after=since):
            activity_id = str(activity.get("id") or "")
            if not activity_id or activity_id in seen:
                continue
            flow = _activity_flow(activity_type, activity)
            if flow is None and activity_type == "FILL":
                flow = _sale_flow(activity, sale_ids)
            if flow is None:
                continue
            flow["activity_id"] = activity_id
            flow.setdefault("order_id", str(activity.get("order_id") or "") or None)
            journal.append("sleeve_activity", flow)
            if flow["shares"]:
                journal.append("share_ownership", {
                    "activity_id": activity_id,
                    "underlying": flow["underlying"],
                    "shares": flow["shares"],
                    "source": activity_type,
                })
            seen.add(activity_id)
            recorded += 1
    return recorded


def _marks(client) -> tuple[list[dict], list[dict]]:
    """Option positions and stock positions of the shared account at the broker's marks."""
    positions = client.all_positions()
    options = [row for row in positions if is_option_row(row)]
    stock = [row for row in positions if not is_option_row(row)]
    return options, stock


def _open(client, journal: OptionsJournal, *, account_equity: float, share: float, now: datetime) -> dict:
    """Write the ledger's base once: the sleeve's starting equity and the marks it opened at."""
    options, stock = _marks(client)
    owned = owned_shares(journal)
    opening_value = _value(options, stock, owned)
    base = {
        "since": now.isoformat(),
        "base_equity": max(0.0, account_equity) * share,
        "opening_value": opening_value,
    }
    journal.append("sleeve_base", base)
    return base


def _value(options: list[dict], stock: list[dict], owned: dict[str, float]) -> float:
    option_value = sum(float(row.get("market_value") or 0) for row in options)
    share_value = sum(float(row.get("market_value") or 0) for row in owned_stock_rows(stock, owned=owned))
    return option_value + share_value


def state(client, *, account_equity: float, share: float, now: datetime, journal: OptionsJournal | None = None) -> dict:
    """Current sleeve equity and its parts. Opens the ledger on first use, then syncs new activity."""
    journal = journal or OptionsJournal(client.account_id)
    records = journal.records("sleeve_base")
    base = records[0] if records else _open(
        client, journal, account_equity=account_equity, share=share, now=now,
    )
    sync(client, journal, since=base["since"])
    options, stock = _marks(client)
    owned = owned_shares(journal)
    owned_rows = owned_stock_rows(stock, owned=owned)
    option_value = sum(float(row.get("market_value") or 0) for row in options)
    share_value = sum(float(row.get("market_value") or 0) for row in owned_rows)
    cash_flow = sum(float(row["cash"]) for row in journal.records("sleeve_activity"))
    pnl = (option_value + share_value - float(base["opening_value"])) + cash_flow
    return {
        "equity": float(base["base_equity"]) + pnl,
        "base_equity": float(base["base_equity"]),
        "pnl": pnl,
        "cash_flow": cash_flow,
        "option_market_value": option_value,
        "owned_share_market_value": share_value,
        "owned_shares": owned,
        "option_rows": options,
        "owned_rows": owned_rows,
        "since": base["since"],
    }
