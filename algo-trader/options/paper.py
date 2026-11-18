"""Independent Alpaca paper runner for the options sleeves.

Run ``python -m options.paper`` for a dry-run report. ``--submit`` enables
orders only at Alpaca's fixed paper endpoint. The Algo equity service remains a
separate process and account. Its equity and positions are not used for options risk.
"""

from __future__ import annotations

import argparse
from dataclasses import replace
from datetime import datetime, timedelta, timezone
from functools import wraps
import fcntl
import hashlib
import json
import logging
import math
import os
from pathlib import Path
import re
from zoneinfo import ZoneInfo

from broker.algo import AlgoAlpaca
from broker.options import OptionsPaperClient
from options.config import load_options_config
from options.costs import OptionsCostModel
from options.data import AlpacaOptionDataProvider, OptionChain, market_pair, parse_snapshot_quote
from options.market_inputs import (
    MarketInputs, configured_dividend_symbols, refresh_dividend_yields, refresh_market_inputs,
)
from options.journal import OptionsJournal
from options.snapshots import TRADING_MODE as OPTIONS_TRADING_MODE
from options.snapshots import previous_close_equity
from options import sleeve_ledger
from options.iv_history import seed_theta_iv_history
from options.models import GreeksSnapshot, OptionContract, OptionLeg
from options.assignment import simulate_early_assignment
from options.risk import (
    PortfolioRiskManager,
    PositionExposure,
    _safe_number,
    pnl_attribution,
    publish_risk_snapshot,
    summarize_portfolio,
)
from options.symbols import parse_occ_symbol
from portfolio.config import ALGO_SERVICE_CONFIG
from portfolio.state_store import AlgoStateStore, StateStoreError
from runtime.paths import DATA_DIR, ROOT
from strategies.llm_driven.ai import LLMSignalBook
from strategies.options.base import OptionsStrategyContext
from strategies.options.base import regime_risk_multiplier
from strategies.options.directional_overlay import (
    DirectionalOverlayStrategy,
    directional_overlay_exit_reason,
)
from strategies.options.llm_driven import LlmDrivenOptionsStrategy
from strategies.options.long_volatility import (
    LongVolatilitySleeve,
    atm_implied_volatility,
    historical_iv_percentile,
    long_volatility_exit_reason,
)
from strategies.options.vrp import VolatilityRiskPremiumStrategy, vrp_exit_reason


LOG = logging.getLogger(__name__)
_OCC_LIKE = re.compile(r"^[A-Z0-9.]{1,6}\d{6}[CP]\d{8}$")
_US_EQUITY_TZ = ZoneInfo("America/New_York")
VRP_STRATEGY_ID = VolatilityRiskPremiumStrategy.strategy_id
VRP_EXIT_KIND = "vrp_exit"
DIRECTIONAL_EXIT_KIND = "directional_overlay_exit"


def _live_options_underlyings() -> list[str]:
    """Underlyings for every options strategy: the live eligible universe, the same names the equity book trades.

    If the selection is stale or too small, the list is empty and no new options entries open
    (existing positions are still managed).
    """
    from options.research.universe_selection import EligibleUniverseError
    from strategies.universe import selected_universe

    try:
        return [str(symbol).upper() for symbol in selected_universe()["tickers"]]
    except EligibleUniverseError as exc:
        LOG.warning("options entries paused: %s", exc)
        return []


def _serialized_options_account(function):
    """Serialize paper scans by account so order sizing cannot race another run."""
    @wraps(function)
    def wrapped(*args, options_client=None, **kwargs):
        client = options_client or OptionsPaperClient()
        digest = hashlib.sha256(client.account_id.encode("utf-8")).hexdigest()[:16]
        lock_dir = DATA_DIR / "options" / "locks"
        lock_dir.mkdir(parents=True, exist_ok=True)
        lock_path = lock_dir / f"{digest}.lock"
        with lock_path.open("a+") as lock_file:
            try:
                fcntl.flock(lock_file.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError as exc:
                raise RuntimeError("an options paper cycle is already running for this account") from exc
            try:
                return function(*args, options_client=client, **kwargs)
            finally:
                fcntl.flock(lock_file.fileno(), fcntl.LOCK_UN)
    return wrapped


def _state_regime() -> tuple[str, str]:
    path = ROOT / ALGO_SERVICE_CONFIG["state_db"]
    try:
        _, portfolio = AlgoStateStore(path).read()
        market = portfolio.get("market_regime") or {}
        return str(market.get("regime") or "unknown"), str(market.get("volatility_state") or "unknown")
    except (StateStoreError, AttributeError, TypeError):
        return "unknown", "unknown"


def _load_directional_equity_signals(
    *, config: dict, now: datetime, selected_underlyings: list[str],
) -> tuple[dict[str, dict], dict]:
    """Use only fresh, healthy Algo entry signals as options overlay inputs."""
    underlyings = {
        str(symbol).strip().upper() for symbol in selected_underlyings if str(symbol).strip()
    }
    diagnostics = {
        "source": "algo_state.strategy_portfolio.last_signals",
        "underlyings": sorted(underlyings),
        "status": "unavailable",
        "scan_at": None,
        "scan_age_seconds": None,
        "selected_symbols": [],
        "candidate_count": 0,
    }
    try:
        _, portfolio = AlgoStateStore(ROOT / ALGO_SERVICE_CONFIG["state_db"]).read()
        if not isinstance(portfolio, dict):
            diagnostics["status"] = "invalid_portfolio_state"
            return {}, diagnostics
        raw_scan_at = portfolio.get("last_scan_at")
        scan_at = datetime.fromisoformat(str(raw_scan_at).replace("Z", "+00:00"))
        if scan_at.tzinfo is None or scan_at.utcoffset() is None:
            diagnostics["status"] = "invalid_scan_timestamp"
            return {}, diagnostics
        scan_at = scan_at.astimezone(timezone.utc)
        now_utc = now.astimezone(timezone.utc)
        age_seconds = max(0.0, (now_utc - scan_at).total_seconds())
        diagnostics.update({
            "scan_at": scan_at.isoformat(),
            "scan_age_seconds": round(age_seconds, 1),
            "scan_status": portfolio.get("last_scan_status"),
            "entries_paused": bool(portfolio.get("entries_paused")),
        })
        if age_seconds > int(config.get("max_signal_age_seconds", 900)):
            diagnostics["status"] = "stale_scan"
            return {}, diagnostics
        if portfolio.get("last_scan_status") != "ok":
            diagnostics["status"] = "scan_not_healthy"
            return {}, diagnostics
        if portfolio.get("entries_paused"):
            diagnostics["status"] = "algo_entries_paused"
            return {}, diagnostics
        rows = portfolio.get("last_signals")
        if not isinstance(rows, list):
            diagnostics["status"] = "invalid_signal_snapshot"
            return {}, diagnostics
    except FileNotFoundError:
        diagnostics["status"] = "missing_algo_state"
        return {}, diagnostics
    except (OSError, json.JSONDecodeError, TypeError, ValueError, AttributeError) as exc:
        diagnostics["status"] = f"invalid_algo_state:{type(exc).__name__}"
        return {}, diagnostics

    min_confidence = float(config.get("min_signal_confidence", 0.60))
    selected: dict[str, dict] = {}
    for row in rows:
        if not isinstance(row, dict):
            continue
        symbol = str(row.get("ticker") or "").strip().upper()
        if symbol not in underlyings:
            continue
        action = str(row.get("action") or "").strip().lower()
        # Algo uses buy/short for entries; sell/cover are equity position exits.
        if action not in {"buy", "short"} or row.get("suppressed_reason"):
            continue
        try:
            confidence = float(row.get("confidence", row.get("strength")))
        except (TypeError, ValueError, OverflowError):
            continue
        if not math.isfinite(confidence):
            continue
        if confidence > 1.0:
            confidence /= 100.0
        if confidence < min_confidence:
            continue
        normalized = {**row, "confidence": confidence}
        previous = selected.get(symbol)
        if previous is None or confidence > float(previous["confidence"]):
            selected[symbol] = normalized

    diagnostics["candidate_count"] = len(selected)
    diagnostics["selected_symbols"] = sorted(selected)
    diagnostics["status"] = "ready" if selected else "no_eligible_signal"
    return selected, diagnostics


def _load_ai_recommendations(tickers: set[str] | None = None) -> tuple[dict, dict]:
    book = LLMSignalBook()
    results = {}
    for ticker in (tickers if tickers is not None else set(book.universe)):
        recommendation = book.recommendation(ticker, universe=set(book.universe))
        if recommendation is not None:
            results[ticker] = recommendation
    return results, book.diagnostics()


def _stock_position_exposures(client: OptionsPaperClient, positions: list[dict]) -> list[PositionExposure]:
    result = []
    for row in positions:
        qty = _safe_number(row.get("qty"))
        if qty == 0:
            continue
        symbol = str(row.get("symbol") or "").upper()
        if not symbol or _OCC_LIKE.fullmatch(symbol):
            continue
        spot = _safe_number(row.get("current_price"))
        if spot <= 0:
            market_value = abs(_safe_number(row.get("market_value")))
            spot = market_value / abs(qty) if market_value > 0 else _safe_number(row.get("avg_entry_price"))
        if spot <= 0:
            spot = client.underlying_price(symbol)
        result.append(PositionExposure(
            underlying=symbol,
            spot=spot,
            delta_shares=qty,
            source="broker_equity_position",
        ))
    return result


def _rolling_drawdown_pct(account_id: str, current_equity: float, sessions: int) -> float | None:
    """How far the options account is below its highest close over the last `sessions` closes.

    Today's live equity counts as a point. Returns None when there is no close history yet, so a new
    account is not blocked before it has any history.
    """
    from reporting import snapshot_store

    closes = [
        float(row["equity"]) for row in snapshot_store.load(OPTIONS_TRADING_MODE, account_id, kind="close")[-sessions:]
        if float(row.get("equity") or 0) > 0
    ]
    if not closes or current_equity <= 0:
        return None
    peak = max([*closes, current_equity])
    return max(0.0, 1.0 - current_equity / peak)


def _sleeve_by_symbol(journal: OptionsJournal) -> dict[str, str]:
    """Map each option leg symbol to the sleeve of the most recent order that opened it."""
    mapping: dict[str, str] = {}
    for record in journal.records("orders"):
        sleeve = str((record.get("signal") or {}).get("strategy") or "")
        if not sleeve:
            continue
        for leg in record.get("legs") or [record.get("symbol")]:
            symbol = str(leg.get("symbol") if isinstance(leg, dict) else leg or "").upper()
            if symbol:
                mapping[symbol] = sleeve
    return mapping


def _option_position_exposures(
    client: OptionsPaperClient,
    positions: list[dict],
    *,
    as_of: datetime,
    feed: str,
    config: dict,
    maintenance_margin: float = 0.0,
    market_inputs: MarketInputs | None = None,
    sleeve_by_symbol: dict[str, str] | None = None,
) -> tuple[list[PositionExposure], list[dict], int, list[str]]:
    option_rows = [
        row for row in positions
        if _safe_number(row.get("qty")) != 0 and _OCC_LIKE.fullmatch(str(row.get("symbol") or "").upper())
    ]
    output, audit_rows, quality = [], [], []
    covered_short_risk: dict[str, float] = {}
    short_groups: dict[tuple[str, object, str], list[tuple[str, float, float]]] = {}
    for row in option_rows:
        symbol = str(row.get("symbol") or "").upper()
        quantity = _safe_number(row.get("qty"))
        if not float(quantity).is_integer():
            continue
        contract = parse_occ_symbol(symbol)
        key = (contract.underlying, contract.expiration, contract.right)
        short_groups.setdefault(key, []).append((symbol, quantity, contract.strike))
    uncovered_shorts = False
    for rows in short_groups.values():
        short_quantity = sum(abs(quantity) for _symbol, quantity, _strike in rows if quantity < 0)
        long_quantity = sum(quantity for _symbol, quantity, _strike in rows if quantity > 0)
        if short_quantity <= 0:
            continue
        if long_quantity < short_quantity:
            uncovered_shorts = True
            continue
        strikes = [strike for _symbol, quantity, strike in rows if quantity != 0]
        spread_width = max(strikes) - min(strikes) if strikes else 0.0
        if spread_width <= 0:
            uncovered_shorts = True
            continue
        # Reserve the full strike width for each short contract. This bounds
        # spread risk conservatively when Alpaca reports zero maintenance
        # margin for a fully paired vertical position.
        for symbol, quantity, _strike in rows:
            if quantity < 0:
                covered_short_risk[symbol] = spread_width * 100.0 * abs(quantity)
    symbols = [str(row["symbol"]).upper() for row in option_rows]
    snapshots: dict = {}
    for offset in range(0, len(symbols), 100):
        snapshots.update(client.option_snapshots(symbols[offset:offset + 100], feed=feed))
    for row in option_rows:
        symbol = str(row["symbol"]).upper()
        quantity = _safe_number(row.get("qty"))
        if not float(quantity).is_integer():
            quality.append(f"fractional_option_position:{symbol}")
            continue
        try:
            raw_contract = client.contract(symbol)
            contract_row = raw_contract.get("option_contract", raw_contract)
            contract = OptionContract(
                symbol=symbol,
                underlying=str(contract_row.get("underlying_symbol") or parse_occ_symbol(symbol).underlying).upper(),
                expiration=datetime.fromisoformat(str(contract_row.get("expiration_date"))).date(),
                right=str(contract_row.get("type") or parse_occ_symbol(symbol).right).lower(),
                strike=_safe_number(contract_row.get("strike_price"), parse_occ_symbol(symbol).strike),
                multiplier=int(_safe_number(contract_row.get("size"), 100)),
                exercise_style=str(contract_row.get("style") or "american").lower(),
                tradable=bool(contract_row.get("tradable", True)),
            )
            spot = client.underlying_price(contract.underlying)
            quote_as_of = max(as_of.astimezone(timezone.utc), datetime.now(timezone.utc))
            rate, dividend_yield = market_pair(
                contract.underlying, quote_as_of, market_inputs=market_inputs,
                rate=float(config["rate"]), dividend_yield=float(config["dividend_yield"]),
            )
            quote = parse_snapshot_quote(
                contract, snapshots.get(symbol) or {}, spot=spot, as_of=quote_as_of,
                feed=feed, rate=rate,
                dividend_yield=dividend_yield,
                max_quote_age_seconds=int(config["max_quote_age_seconds"]),
            )
            if quote is None:
                raise ValueError("option position has no fresh two-sided quote")
            scale = quantity * contract.multiplier
            assignment_shares = abs(int(quantity)) * contract.multiplier if quantity < 0 and contract.exercise_style == "american" else 0
            market_value = abs(_safe_number(row.get("market_value")))
            simulated_assignment = None
            if quantity < 0 and float(quantity).is_integer():
                simulated_assignment = simulate_early_assignment(
                    OptionLeg(contract, "sell", int(abs(quantity)), bid=quote.bid, ask=quote.ask, greeks=quote.greeks),
                    contracts=1,
                    underlying_price=spot,
                    as_of=as_of.date(),
                    expected_dividend_per_share=_safe_number((config.get("dividends") or {}).get(contract.underlying)),
                    extrinsic_threshold=float(config.get("assignment_extrinsic_threshold", 0.02)),
                )
            output.append(PositionExposure(
                underlying=contract.underlying,
                sleeve=(sleeve_by_symbol or {}).get(symbol, ""),
                spot=spot,
                delta_shares=quote.greeks.delta * scale,
                gamma=quote.greeks.gamma * scale,
                theta_per_day=quote.greeks.theta * scale,
                vega_per_volatility=quote.greeks.vega * scale,
                # Individual short legs can be temporarily uncovered after early assignment.
                max_loss=market_value if quantity > 0 else covered_short_risk.get(symbol, 0.0),
                margin=(covered_short_risk.get(symbol, 0.0) if quantity < 0 and maintenance_margin <= 0 else 0.0),
                assignment_shares=assignment_shares,
                short_call_shares=(
                    abs(int(quantity)) * contract.multiplier
                    if quantity < 0 and contract.right == "call" else 0
                ),
                source="broker_option_position",
            ))
            if simulated_assignment:
                output.append(PositionExposure(
                    underlying=contract.underlying,
                    spot=spot,
                    delta_shares=simulated_assignment.resulting_share_change,
                    source="simulated_early_assignment_scenario",
                ))
            audit_rows.append({
                "symbol": symbol,
                "underlying": contract.underlying,
                "qty": quantity,
                "average_entry_price": _safe_number(row.get("avg_entry_price")),
                "market_value": _safe_number(row.get("market_value")),
                "bid": quote.bid,
                "ask": quote.ask,
                "midpoint": quote.midpoint,
                "greeks": quote.greeks,
                "multiplier": contract.multiplier,
                "spot": spot,
                "expiration": contract.expiration,
                "quote_at": quote.observed_at,
                "simulated_assignment": simulated_assignment,
            })
        except Exception as exc:
            quality.append(f"open_option_position_unpriced:{symbol}:{type(exc).__name__}")
    # Account-level maintenance margin is attached to a synthetic row to avoid
    # multiplying it once per contract. This is a conservative fallback, not
    # the broker's spread payoff calculation.
    if maintenance_margin > 0:
        output.append(PositionExposure(
            underlying="OPTIONS_MARGIN", spot=1.0, delta_shares=0.0,
            max_loss=maintenance_margin, margin=maintenance_margin, source="broker_account_margin",
        ))
    if uncovered_shorts and maintenance_margin <= 0:
        quality.append("short_option_positions_without_broker_maintenance_margin")
    return output, audit_rows, len({(item["underlying"], item["expiration"]) for item in audit_rows}), quality


def _pending_open_option_positions(open_orders: list[dict]) -> tuple[list[dict], int, set[str], list[str]]:
    """Represent unfilled opening orders as positions for conservative risk sizing."""
    positions = []
    symbols: set[str] = set()
    errors = []
    order_count = 0
    for order in open_orders:
        total_qty = _safe_number(order.get("qty"))
        filled_qty = _safe_number(order.get("filled_qty"))
        if total_qty <= 0 or not float(total_qty).is_integer() or filled_qty < 0:
            errors.append("open_option_order_missing_or_invalid_quantity")
            continue
        remaining = total_qty - filled_qty
        if remaining <= 0:
            continue
        if not float(remaining).is_integer():
            errors.append("fractional_remaining_open_option_order")
            continue
        raw_legs = order.get("legs")
        legs = raw_legs if isinstance(raw_legs, list) and raw_legs else [order]
        order_positions = []
        for leg in legs:
            intent = str(leg.get("position_intent") or "").lower()
            if intent in {"buy_to_close", "sell_to_close"}:
                continue
            if intent not in {"buy_to_open", "sell_to_open"}:
                errors.append("open_option_order_missing_position_intent")
                continue
            symbol = str(leg.get("symbol") or "").upper()
            if not _OCC_LIKE.fullmatch(symbol):
                errors.append("open_option_order_missing_occ_symbol")
                continue
            ratio = _safe_number(leg.get("ratio_qty"), _safe_number(leg.get("qty"), 1.0))
            if ratio <= 0 or not float(ratio).is_integer():
                errors.append(f"invalid_open_option_order_ratio:{symbol}")
                continue
            signed_qty = int(remaining) * int(ratio) * (1 if intent == "buy_to_open" else -1)
            # For a long leg, reserve the full order debit as a conservative
            # premium loss. Short-leg spread width is reserved by the position
            # risk adapter below.
            limit_price = abs(_safe_number(order.get("limit_price")))
            market_value = limit_price * 100.0 * abs(signed_qty) if signed_qty > 0 else 0.0
            order_positions.append({"symbol": symbol, "qty": signed_qty, "market_value": market_value})
            symbols.add(symbol)
        if order_positions:
            positions.extend(order_positions)
            order_count += 1
    return positions, order_count, symbols, errors


def _position_attributions(journal: OptionsJournal, audit_rows: list[dict], now: datetime) -> list[dict]:
    previous = journal.latest("greeks") or {}
    old_by_symbol = {
        str(item.get("symbol")): item
        for item in previous.get("positions", [])
        if isinstance(item, dict) and item.get("symbol")
    }
    result = []
    for current in audit_rows:
        old = old_by_symbol.get(current["symbol"])
        if not old:
            continue
        try:
            old_greeks = old.get("greeks") or {}
            stamp = datetime.fromisoformat(str(old.get("quote_at")).replace("Z", "+00:00"))
            if stamp.tzinfo is None:
                continue
            current_qty = _safe_number(current.get("qty"))
            old_qty = _safe_number(old.get("qty"))
            if current_qty != old_qty:
                continue
            multiplier = int(current.get("multiplier") or 100)
            pnl = (
                (float(current["midpoint"]) - float(old["midpoint"]))
                * current_qty * multiplier
            )
            greeks = GreeksSnapshot(
                delta=_safe_number(old_greeks.get("delta")) * (1 if current_qty > 0 else -1),
                gamma=_safe_number(old_greeks.get("gamma")) * (1 if current_qty > 0 else -1),
                theta=_safe_number(old_greeks.get("theta")) * (1 if current_qty > 0 else -1),
                vega=_safe_number(old_greeks.get("vega")) * (1 if current_qty > 0 else -1),
                rho=_safe_number(old_greeks.get("rho")) * (1 if current_qty > 0 else -1),
                implied_volatility=_safe_number(old_greeks.get("implied_volatility")),
                observed_at=stamp,
                source=str(old_greeks.get("source") or "journal"),
            )
            current_greeks = current.get("greeks") or {}
            current_iv = (
                current_greeks.implied_volatility
                if isinstance(current_greeks, GreeksSnapshot)
                else _safe_number(current_greeks.get("implied_volatility"))
            )
            elapsed_days = max(0.0, (now.astimezone(timezone.utc) - stamp.astimezone(timezone.utc)).total_seconds() / 86400)
            result.append({
                "symbol": current["symbol"],
                "attribution": pnl_attribution(
                    previous_greeks=greeks,
                    underlying_move=float(current["spot"]) - float(old["spot"]),
                    implied_volatility_move=current_iv - greeks.implied_volatility,
                    days_elapsed=elapsed_days,
                    multiplier=multiplier,
                    contracts=int(abs(current_qty)),
                    realized_pnl=pnl,
                ),
            })
        except (KeyError, TypeError, ValueError):
            continue
    return result


def _order_payload(signal, contracts: int, limit_price: float, client_order_id: str) -> dict:
    structure = signal.structure
    if not all(leg.contract.tradable for leg in structure.legs):
        raise ValueError("cannot submit model or historical synthetic contracts")
    if len(structure.legs) == 1:
        leg = structure.legs[0]
        return {
            "symbol": leg.contract.symbol,
            "qty": str(contracts * leg.ratio_qty),
            "side": leg.side,
            "type": "limit",
            "limit_price": str(max(0.01, round(abs(limit_price), 2))),
            "time_in_force": "day",
            "position_intent": leg.position_intent,
            "client_order_id": client_order_id,
        }
    return {
        "order_class": "mleg",
        "qty": str(contracts),
        "type": "limit",
        "limit_price": str(round(limit_price, 2)),
        "time_in_force": "day",
        "client_order_id": client_order_id,
        "legs": [
            {
                "symbol": leg.contract.symbol,
                "ratio_qty": str(leg.ratio_qty),
                "side": leg.side,
                "position_intent": leg.position_intent,
            }
            for leg in structure.legs
        ],
    }


def _long_volatility_exit_plans(
    *,
    journal: OptionsJournal,
    broker_orders: list[dict],
    positions: list[dict],
    position_audit: list[dict],
    now: datetime,
    volatility_state: str,
    config: dict,
    slippage_per_contract: float,
) -> list[dict]:
    """Recover live sleeve structures from journaled multi-leg intents and holdings."""
    def value(record, key, default=None):
        return record.get(key, default) if isinstance(record, dict) else getattr(record, key, default)

    broker_by_client_id = {
        str(order.get("client_order_id") or ""): order
        for order in broker_orders if order.get("client_order_id")
    }
    latest_records = {}
    for record in journal.rows("orders"):
        client_order_id = str(record.get("client_order_id") or "")
        if client_order_id:
            latest_records[client_order_id] = record
    order_records = list(latest_records.values())
    already_closed = {
        str(row.get("entry_client_order_id"))
        for row in order_records
        if row.get("kind") == "long_volatility_exit"
        and str(((row.get("broker_response") or {}).get("status") or "")).lower() == "filled"
    }
    position_by_symbol = {
        str(row.get("symbol") or "").upper(): row
        for row in positions if row.get("symbol")
    }
    audit_by_symbol = {
        str(row.get("symbol") or "").upper(): row
        for row in position_audit if row.get("symbol")
    }
    plans = []
    for record in order_records:
        signal = record.get("signal") or {}
        if signal.get("strategy") != LongVolatilitySleeve.strategy_id:
            continue
        entry_client_order_id = str(record.get("client_order_id") or "")
        if not entry_client_order_id or entry_client_order_id in already_closed:
            continue
        payload = record.get("order") or {}
        response = record.get("broker_response") or {}
        broker_order = broker_by_client_id.get(entry_client_order_id) or response
        status = str(broker_order.get("status") or "").lower()
        if status not in {"filled", "partially_filled"}:
            continue
        entry_legs = payload.get("legs") or []
        if len(entry_legs) != 2:
            continue
        actual_legs = []
        filled_units = []
        valid = True
        for leg in entry_legs:
            symbol = str(leg.get("symbol") or "").upper()
            position = position_by_symbol.get(symbol)
            audit = audit_by_symbol.get(symbol)
            ratio = int(_safe_number(leg.get("ratio_qty"), 0))
            qty = int(_safe_number((position or {}).get("qty"), 0))
            expected_sign = 1 if str(leg.get("side", "")).lower() == "buy" else -1
            if not position or not audit or ratio <= 0 or qty * expected_sign <= 0 or abs(qty) % ratio:
                valid = False
                break
            filled_units.append(abs(qty) // ratio)
            actual_legs.append((leg, position, audit, ratio, qty))
        if not valid or not filled_units or min(filled_units) <= 0 or len(set(filled_units)) != 1:
            continue
        units = filled_units[0]
        recorded_fill_units = int(_safe_number(
            broker_order.get("filled_qty"),
            _safe_number(payload.get("qty"), 0),
        ))
        if recorded_fill_units <= 0 or units != recorded_fill_units:
            # Do not close a netted holding that may include unrelated option trades.
            continue
        if any(str(leg.get("side", "")).lower() != "buy" for leg, *_rest in actual_legs):
            continue
        entry_debit = sum(
            _safe_number(position.get("avg_entry_price")) * abs(qty)
            * int(_safe_number(audit.get("multiplier"), 100))
            for _leg, position, audit, _ratio, qty in actual_legs
        )
        current_value = sum(
            _safe_number(audit.get("bid")) * abs(qty)
            * int(_safe_number(audit.get("multiplier"), 100))
            for _leg, _position, audit, _ratio, qty in actual_legs
        )
        expirations = [
            datetime.fromisoformat(str(audit["expiration"])).date()
            for _leg, _position, audit, _ratio, _qty in actual_legs
            if audit.get("expiration")
        ]
        if len(expirations) != 2 or expirations[0] != expirations[1]:
            continue
        entry_stamp = None
        try:
            entry_stamp = datetime.fromisoformat(str(signal.get("created_at")).replace("Z", "+00:00"))
            if entry_stamp.tzinfo is None:
                entry_stamp = None
        except (TypeError, ValueError):
            pass
        if entry_stamp is None:
            entry_stamp = now
        market_date = now.astimezone(_US_EQUITY_TZ).date()
        held_days = max(0, (market_date - entry_stamp.astimezone(_US_EQUITY_TZ).date()).days)
        exit_reason = long_volatility_exit_reason(
            entry_debit=entry_debit,
            current_value=current_value,
            held_days=held_days,
            days_to_expiry=(expirations[0] - market_date).days,
            regime=volatility_state,
            entry_regime=str(
                (signal.get("data_quality") or {}).get("activation_state")
                or signal.get("regime")
                or "unknown"
            ),
            config=config,
        )
        close_legs = [
            {
                "symbol": str(leg.get("symbol")).upper(),
                "ratio_qty": str(ratio),
                "side": "sell",
                "position_intent": "sell_to_close",
            }
            for leg, _position, _audit, ratio, _qty in actual_legs
        ]
        multiplier = int(_safe_number(actual_legs[0][2].get("multiplier"), 100))
        leg_units = sum(ratio for _leg, _position, _audit, ratio, _qty in actual_legs)
        credit_limit = max(0.01, current_value / max(units * multiplier, 1) - slippage_per_contract * leg_units / multiplier)
        close_payload = {
            "order_class": "mleg",
            "qty": str(units),
            "type": "limit",
            "limit_price": str(round(-credit_limit, 2)),
            "time_in_force": "day",
            "legs": close_legs,
        }
        greek_path_point = {
            "at": now.isoformat(),
            "delta": sum(_safe_number(value(audit.get("greeks"), "delta")) * qty * int(_safe_number(audit.get("multiplier"), 100)) for _leg, _position, audit, _ratio, qty in actual_legs),
            "gamma": sum(_safe_number(value(audit.get("greeks"), "gamma")) * qty * int(_safe_number(audit.get("multiplier"), 100)) for _leg, _position, audit, _ratio, qty in actual_legs),
            "vega": sum(_safe_number(value(audit.get("greeks"), "vega")) * qty * int(_safe_number(audit.get("multiplier"), 100)) for _leg, _position, audit, _ratio, qty in actual_legs),
            "theta": sum(_safe_number(value(audit.get("greeks"), "theta")) * qty * int(_safe_number(audit.get("multiplier"), 100)) for _leg, _position, audit, _ratio, qty in actual_legs),
            "iv": [
                _safe_number(value(audit.get("greeks"), "implied_volatility"))
                for _leg, _position, audit, _ratio, _qty in actual_legs
            ],
        }
        plans.append({
            "entry_client_order_id": entry_client_order_id,
            "underlying": signal.get("underlying"),
            "structure_id": signal.get("structure_id"),
            "structure_type": signal.get("structure_type"),
            "entry_reason": signal.get("reason"),
            "entry_regime": signal.get("regime"),
            "entry_iv_percentile": (signal.get("data_quality") or {}).get("iv_percentile"),
            "entry_debit": entry_debit,
            "current_value": current_value,
            "held_days": held_days,
            "exit_reason": exit_reason,
            "contracts": units,
            "greek_path_point": greek_path_point,
            "order": close_payload if exit_reason else None,
        })
    return plans


def _directional_overlay_exit_plans(
    *,
    journal: OptionsJournal,
    broker_orders: list[dict],
    positions: list[dict],
    position_audit: list[dict],
    now: datetime,
    config: dict,
    slippage_per_contract: float,
) -> list[dict]:
    """Manage filled directional debit verticals using current broker marks."""
    broker_by_client_id = {
        str(order.get("client_order_id") or ""): order
        for order in broker_orders if order.get("client_order_id")
    }
    latest_records = {}
    for record in journal.rows("orders"):
        client_order_id = str(record.get("client_order_id") or "")
        if client_order_id:
            latest_records[client_order_id] = record
    order_records = list(latest_records.values())
    already_closed = {
        str(row.get("entry_client_order_id"))
        for row in order_records
        if row.get("kind") == "directional_overlay_exit"
        and str(((row.get("broker_response") or {}).get("status") or "")).lower() == "filled"
    }
    position_by_symbol = {
        str(row.get("symbol") or "").upper(): row
        for row in positions if row.get("symbol")
    }
    audit_by_symbol = {
        str(row.get("symbol") or "").upper(): row
        for row in position_audit if row.get("symbol")
    }
    plans = []
    for record in order_records:
        signal = record.get("signal") or {}
        if signal.get("strategy") != DirectionalOverlayStrategy.strategy_id:
            continue
        entry_client_order_id = str(record.get("client_order_id") or "")
        if not entry_client_order_id or entry_client_order_id in already_closed:
            continue
        payload = record.get("order") or {}
        response = record.get("broker_response") or {}
        broker_order = broker_by_client_id.get(entry_client_order_id) or response
        if str(broker_order.get("status") or "").lower() not in {"filled", "partially_filled"}:
            continue
        entry_legs = payload.get("legs") or []
        if len(entry_legs) != 2:
            continue
        actual_legs = []
        filled_units = []
        valid = True
        for leg in entry_legs:
            symbol = str(leg.get("symbol") or "").upper()
            position = position_by_symbol.get(symbol)
            audit = audit_by_symbol.get(symbol)
            ratio = int(_safe_number(leg.get("ratio_qty"), 0))
            qty = int(_safe_number((position or {}).get("qty"), 0))
            side = str(leg.get("side") or "").lower()
            expected_sign = 1 if side == "buy" else -1 if side == "sell" else 0
            if (
                not position or not audit or ratio <= 0 or expected_sign == 0
                or qty * expected_sign <= 0 or abs(qty) % ratio
            ):
                valid = False
                break
            filled_units.append(abs(qty) // ratio)
            actual_legs.append((leg, position, audit, ratio, qty))
        if not valid or not filled_units or min(filled_units) <= 0 or len(set(filled_units)) != 1:
            continue
        units = filled_units[0]
        recorded_fill_units = int(_safe_number(
            broker_order.get("filled_qty"), _safe_number(payload.get("qty"), 0),
        ))
        if recorded_fill_units <= 0 or units != recorded_fill_units:
            continue
        entry_debit = 0.0
        current_value = 0.0
        close_legs = []
        leg_units = 0
        multipliers = set()
        for leg, position, audit, ratio, qty in actual_legs:
            side = str(leg.get("side") or "").lower()
            multiplier = int(_safe_number(audit.get("multiplier"), 100))
            multipliers.add(multiplier)
            sign = 1.0 if side == "buy" else -1.0
            entry_debit += sign * _safe_number(position.get("avg_entry_price")) * abs(qty) * multiplier
            liquidation_mark = _safe_number(audit.get("bid" if side == "buy" else "ask"))
            if liquidation_mark <= 0:
                valid = False
                break
            current_value += sign * liquidation_mark * abs(qty) * multiplier
            close_legs.append({
                "symbol": str(leg.get("symbol")).upper(),
                "ratio_qty": str(ratio),
                "side": "sell" if side == "buy" else "buy",
                "position_intent": "sell_to_close" if side == "buy" else "buy_to_close",
            })
            leg_units += ratio
        if not valid or entry_debit <= 0 or len(multipliers) != 1:
            continue
        expirations = [
            datetime.fromisoformat(str(audit["expiration"])).date()
            for _leg, _position, audit, _ratio, _qty in actual_legs
            if audit.get("expiration")
        ]
        if len(expirations) != 2 or expirations[0] != expirations[1]:
            continue
        try:
            entry_stamp = datetime.fromisoformat(str(signal.get("created_at")).replace("Z", "+00:00"))
            if entry_stamp.tzinfo is None or entry_stamp.utcoffset() is None:
                continue
        except (TypeError, ValueError):
            continue
        market_date = now.astimezone(_US_EQUITY_TZ).date()
        held_days = max(0, (market_date - entry_stamp.astimezone(_US_EQUITY_TZ).date()).days)
        days_to_expiry = (expirations[0] - market_date).days
        exit_reason = directional_overlay_exit_reason(
            entry_debit=entry_debit,
            current_value=current_value,
            held_days=held_days,
            days_to_expiry=days_to_expiry,
            config=config,
        )
        multiplier = next(iter(multipliers))
        close_limit = -current_value / max(units * multiplier, 1)
        close_limit += slippage_per_contract * leg_units / multiplier
        close_payload = {
            "order_class": "mleg",
            "qty": str(units),
            "type": "limit",
            "limit_price": str(round(close_limit, 2)),
            "time_in_force": "day",
            "legs": close_legs,
        }
        greek_path_point = {
            "at": now.isoformat(),
            "delta": sum(_safe_number((audit.get("greeks") or {}).get("delta")) * qty * int(_safe_number(audit.get("multiplier"), 100)) for _leg, _position, audit, _ratio, qty in actual_legs),
            "gamma": sum(_safe_number((audit.get("greeks") or {}).get("gamma")) * qty * int(_safe_number(audit.get("multiplier"), 100)) for _leg, _position, audit, _ratio, qty in actual_legs),
            "vega": sum(_safe_number((audit.get("greeks") or {}).get("vega")) * qty * int(_safe_number(audit.get("multiplier"), 100)) for _leg, _position, audit, _ratio, qty in actual_legs),
            "theta": sum(_safe_number((audit.get("greeks") or {}).get("theta")) * qty * int(_safe_number(audit.get("multiplier"), 100)) for _leg, _position, audit, _ratio, qty in actual_legs),
        }
        plans.append({
            "entry_client_order_id": entry_client_order_id,
            "underlying": signal.get("underlying"),
            "structure_id": signal.get("structure_id"),
            "structure_type": signal.get("structure_type"),
            "entry_reason": signal.get("reason"),
            "entry_debit": entry_debit,
            "current_value": current_value,
            "held_days": held_days,
            "days_to_expiry": days_to_expiry,
            "exit_reason": exit_reason,
            "contracts": units,
            "greek_path_point": greek_path_point,
            "order": close_payload if exit_reason else None,
        })
    return plans


def _vrp_exit_plans(
    *,
    journal: OptionsJournal,
    broker_orders: list[dict],
    positions: list[dict],
    position_audit: list[dict],
    now: datetime,
    config: dict,
    slippage_per_contract: float,
) -> list[dict]:
    """Manage filled VRP iron condors: close on the stop or the holding limit at current broker marks."""
    broker_by_client_id = {
        str(order.get("client_order_id") or ""): order
        for order in broker_orders if order.get("client_order_id")
    }
    latest_records = {}
    for record in journal.rows("orders"):
        client_order_id = str(record.get("client_order_id") or "")
        if client_order_id:
            latest_records[client_order_id] = record
    already_closed = {
        str(row.get("entry_client_order_id"))
        for row in latest_records.values()
        if row.get("kind") == VRP_EXIT_KIND
        and str(((row.get("broker_response") or {}).get("status") or "")).lower() == "filled"
    }
    position_by_symbol = {str(row.get("symbol") or "").upper(): row for row in positions if row.get("symbol")}
    audit_by_symbol = {str(row.get("symbol") or "").upper(): row for row in position_audit if row.get("symbol")}
    plans = []
    for record in latest_records.values():
        signal = record.get("signal") or {}
        if signal.get("strategy") != VRP_STRATEGY_ID:
            continue
        entry_client_order_id = str(record.get("client_order_id") or "")
        if not entry_client_order_id or entry_client_order_id in already_closed:
            continue
        payload = record.get("order") or {}
        response = record.get("broker_response") or {}
        broker_order = broker_by_client_id.get(entry_client_order_id) or response
        if str(broker_order.get("status") or "").lower() not in {"filled", "partially_filled"}:
            continue
        entry_legs = payload.get("legs") or []
        if len(entry_legs) != 4:
            continue
        actual_legs = []
        filled_units = []
        valid = True
        for leg in entry_legs:
            symbol = str(leg.get("symbol") or "").upper()
            position = position_by_symbol.get(symbol)
            audit = audit_by_symbol.get(symbol)
            ratio = int(_safe_number(leg.get("ratio_qty"), 0))
            qty = int(_safe_number((position or {}).get("qty"), 0))
            side = str(leg.get("side") or "").lower()
            expected_sign = 1 if side == "buy" else -1 if side == "sell" else 0
            if (
                not position or not audit or ratio <= 0 or expected_sign == 0
                or qty * expected_sign <= 0 or abs(qty) % ratio
            ):
                valid = False
                break
            filled_units.append(abs(qty) // ratio)
            actual_legs.append((leg, position, audit, ratio, qty))
        if not valid or not filled_units or min(filled_units) <= 0 or len(set(filled_units)) != 1:
            continue
        units = filled_units[0]
        recorded_fill_units = int(_safe_number(broker_order.get("filled_qty"), _safe_number(payload.get("qty"), 0)))
        if recorded_fill_units <= 0 or units != recorded_fill_units:
            continue
        entry_credit = 0.0
        current_value = 0.0
        close_legs = []
        leg_units = 0
        multipliers = set()
        for leg, position, audit, ratio, qty in actual_legs:
            side = str(leg.get("side") or "").lower()
            multiplier = int(_safe_number(audit.get("multiplier"), 100))
            multipliers.add(multiplier)
            sign = 1.0 if side == "buy" else -1.0
            # Entry credit is the premium received, net of premium paid, at the fill prices.
            entry_credit -= sign * _safe_number(position.get("avg_entry_price")) * abs(qty) * multiplier
            # Closing a short leg buys it back at the ask; closing a long leg sells it at the bid.
            close_mark = _safe_number(audit.get("ask" if side == "sell" else "bid"))
            if close_mark <= 0:
                valid = False
                break
            current_value += sign * close_mark * abs(qty) * multiplier
            close_legs.append({
                "symbol": str(leg.get("symbol")).upper(),
                "ratio_qty": str(ratio),
                "side": "sell" if side == "buy" else "buy",
                "position_intent": "sell_to_close" if side == "buy" else "buy_to_close",
            })
            leg_units += ratio
        if not valid or entry_credit <= 0 or len(multipliers) != 1:
            continue
        try:
            entry_stamp = datetime.fromisoformat(str(signal.get("created_at")).replace("Z", "+00:00"))
            if entry_stamp.tzinfo is None or entry_stamp.utcoffset() is None:
                continue
        except (TypeError, ValueError):
            continue
        market_date = now.astimezone(_US_EQUITY_TZ).date()
        held_days = max(0, (market_date - entry_stamp.astimezone(_US_EQUITY_TZ).date()).days)
        # The position value is negative for a short condor; PnL if closed now is credit plus that value.
        pnl_if_closed = entry_credit + current_value
        exit_reason = vrp_exit_reason(
            entry_credit=entry_credit, pnl_if_closed=pnl_if_closed, held_days=held_days, config=config,
        )
        multiplier = next(iter(multipliers))
        # Positive limit = net debit paid to buy the condor back, plus the modelled slippage.
        close_limit = -current_value / max(units * multiplier, 1)
        close_limit += slippage_per_contract * leg_units / multiplier
        plans.append({
            "entry_client_order_id": entry_client_order_id,
            "underlying": signal.get("underlying"),
            "structure_id": signal.get("structure_id"),
            "structure_type": signal.get("structure_type"),
            "entry_reason": signal.get("reason"),
            "entry_credit": entry_credit,
            "current_value": current_value,
            "pnl_if_closed": pnl_if_closed,
            "held_days": held_days,
            "exit_reason": exit_reason,
            "contracts": units,
            "order": {
                "order_class": "mleg",
                "qty": str(units),
                "type": "limit",
                "limit_price": str(round(close_limit, 2)),
                "time_in_force": "day",
                "legs": close_legs,
            } if exit_reason else None,
        })
    return plans


_MARK_FIELDS = (
    "entry_debit", "entry_credit", "current_value", "pnl_if_closed", "held_days",
    "days_to_expiry", "greek_path_point", "exit_reason",
)


def _process_exit_plans(
    plans: list[dict],
    *,
    kind: str,
    mark_kind: str,
    label: str,
    account_id: str,
    now: datetime,
    journal: OptionsJournal,
    all_orders: list[dict],
    client,
    submit: bool,
    lifecycle_decisions: list[dict],
) -> set[str]:
    """Journal each open structure's mark, then submit its close at most once per exit reason.

    Shared by every structure that exits in the cycle. Returns the underlyings still under management.
    """
    managed: set[str] = set()
    for plan in plans:
        underlying = str(plan.get("underlying") or "").upper()
        if underlying:
            managed.add(underlying)
        journal.append("strategy_greeks", {
            "kind": mark_kind,
            "entry_client_order_id": plan["entry_client_order_id"],
            "underlying": underlying,
            "structure_id": plan.get("structure_id"),
            **{field: plan.get(field) for field in _MARK_FIELDS},
        })
        if not plan["exit_reason"]:
            continue
        identity = (
            f"{account_id}:{now.astimezone(_US_EQUITY_TZ).date()}:{kind}:"
            f"{plan['entry_client_order_id']}:{plan['exit_reason']}"
        )
        exit_client_order_id = "optx-" + hashlib.sha256(identity.encode()).hexdigest()[:30]
        prior_intent = journal.latest_matching("orders", "client_order_id", exit_client_order_id)
        prior_broker_order = next(
            (order for order in all_orders if str(order.get("client_order_id") or "") == exit_client_order_id),
            None,
        )
        result = {
            "kind": kind,
            "underlying": underlying,
            "structure_id": plan.get("structure_id"),
            "entry_client_order_id": plan["entry_client_order_id"],
            "client_order_id": exit_client_order_id,
            "exit_reason": plan["exit_reason"],
            "entry_reason": plan.get("entry_reason"),
            **{field: plan.get(field) for field in _MARK_FIELDS if field != "exit_reason"},
            "approved": False,
        }
        if prior_broker_order or (
            prior_intent is not None
            and (not submit or prior_intent.get("status") != "dry_run")
        ):
            result["reason"] = f"this {label} exit already has an order intent"
        else:
            close_payload = {**plan["order"], "client_order_id": exit_client_order_id}
            result.update({
                "approved": True,
                "order": close_payload,
                "status": "dry_run" if not submit else "submitting",
            })
            base = {
                "kind": kind,
                "client_order_id": exit_client_order_id,
                "entry_client_order_id": plan["entry_client_order_id"],
                "order": close_payload,
                "exit_reason": plan["exit_reason"],
                "mark": plan,
            }
            if submit:
                journal.append("orders", {**base, "status": "submitting"})
                response = client.submit_order(close_payload)
                result["broker_order"] = response
                result["status"] = str(response.get("status") or "accepted").lower()
                journal.append("orders", {**base, "status": "submitted", "broker_response": response})
            else:
                journal.append("orders", {**base, "status": "dry_run"})
        lifecycle_decisions.append(result)
    return managed


_TERMINAL_ORDER_STATUSES = {"filled", "canceled", "expired", "rejected"}
_SHARE_SALE_BAND = 0.0025  # execution.marketable_limit_band_bps: 25 bp through the quote


VRP_ASSIGNMENT_KIND = "vrp_assignment_close"


def _vrp_assignment_close_plans(
    *,
    journal: OptionsJournal,
    positions: list[dict],
    position_audit: list[dict],
    now: datetime,
    slippage_per_contract: float,
) -> tuple[list[dict], set[str]]:
    """Close the surviving legs of a VRP condor once one of its legs was assigned or exercised.

    A condor with a leg gone is otherwise unmanaged. Only a leg explained by an assignment or
    exercise in the sleeve ledger triggers this; a leg that expired worthless does not. Returns the
    close plans and every underlying with a broken condor, so shares are not sold while legs remain.
    """
    assigned = {
        str(row.get("symbol") or "").upper()
        for row in journal.records("sleeve_activity")
        if row.get("activity_type") in {"OPASN", "OPEXC"}
    }
    position_by_symbol = {str(row.get("symbol") or "").upper(): row for row in positions if row.get("symbol")}
    audit_by_symbol = {str(row.get("symbol") or "").upper(): row for row in position_audit if row.get("symbol")}
    latest: dict[str, dict] = {}
    for record in journal.rows("orders"):
        client_order_id = str(record.get("client_order_id") or "")
        if client_order_id:
            latest[client_order_id] = record
    plans: list[dict] = []
    broken: set[str] = set()
    for record in latest.values():
        signal = record.get("signal") or {}
        if signal.get("strategy") != VRP_STRATEGY_ID:
            continue
        if str(((record.get("broker_response") or {}).get("status") or "")).lower() not in {"filled", "partially_filled"}:
            continue
        entry_client_order_id = str(record.get("client_order_id") or "")
        entry_legs = (record.get("order") or {}).get("legs") or []
        symbols = [str(leg.get("symbol") or "").upper() for leg in entry_legs]
        missing = [symbol for symbol in symbols if symbol not in position_by_symbol]
        if not missing or not any(symbol in assigned for symbol in missing):
            continue
        remaining = [symbol for symbol in symbols if symbol in position_by_symbol]
        if not remaining:
            continue
        broken.add(str(signal.get("underlying") or "").upper())
        entry_side = {str(leg.get("symbol") or "").upper(): str(leg.get("side") or "").lower() for leg in entry_legs}
        quantities = {abs(int(_safe_number(position_by_symbol[symbol].get("qty"), 0))) for symbol in remaining}
        if len(quantities) != 1 or 0 in quantities or any(symbol not in audit_by_symbol for symbol in remaining):
            continue  # Fail closed: no close without a unit size and marks for every leg.
        units = quantities.pop()
        legs_to_close = []
        value = 0.0
        multipliers = set()
        for symbol in remaining:
            audit = audit_by_symbol[symbol]
            side = entry_side.get(symbol, "")
            multiplier = int(_safe_number(audit.get("multiplier"), 100))
            multipliers.add(multiplier)
            sign = 1.0 if side == "buy" else -1.0
            mark = _safe_number(audit.get("ask" if side == "sell" else "bid"))
            if mark <= 0:
                value = None
                break
            value += sign * mark * units * multiplier
            legs_to_close.append({
                "symbol": symbol,
                "ratio_qty": "1",
                "side": "sell" if side == "buy" else "buy",
                "position_intent": "sell_to_close" if side == "buy" else "buy_to_close",
            })
        if value is None or len(multipliers) != 1:
            continue
        if len(legs_to_close) >= 2:
            # Closing a multi-leg structure at its net mark, plus modelled slippage per contract.
            multiplier = next(iter(multipliers))
            close_limit = -value / max(units * multiplier, 1) + slippage_per_contract * len(legs_to_close) / multiplier
            order = {
                "order_class": "mleg",
                "qty": str(units),
                "type": "limit",
                "limit_price": str(round(close_limit, 2)),
                "time_in_force": "day",
                "legs": legs_to_close,
            }
        else:
            leg = legs_to_close[0]
            audit = audit_by_symbol[leg["symbol"]]
            # A single leg is closed through the quote, 25 bp inside it, like the share sales.
            # Round toward the inside of the market: down for a sell, up for a buy.
            if leg["side"] == "sell":
                price = math.floor(_safe_number(audit.get("bid")) * (1 - _SHARE_SALE_BAND) * 100) / 100
            else:
                price = math.ceil(_safe_number(audit.get("ask")) * (1 + _SHARE_SALE_BAND) * 100) / 100
            order = {
                "symbol": leg["symbol"],
                "qty": str(units),
                "side": leg["side"],
                "type": "limit",
                "limit_price": f"{max(price, 0.01):.2f}",
                "time_in_force": "day",
            }
        plans.append({
            "entry_client_order_id": entry_client_order_id,
            "underlying": str(signal.get("underlying") or "").upper(),
            "structure_id": signal.get("structure_id"),
            "entry_reason": signal.get("reason"),
            "assigned_legs": missing,
            "exit_reason": "assignment_leg_closed",
            "contracts": units,
            "order": order,
        })
    return plans, broken


def _owned_share_sales(
    *,
    client,
    journal: OptionsJournal,
    account_id: str,
    owned_rows: list[dict],
    now: datetime,
    submit: bool,
    lifecycle_decisions: list[dict],
    blocked_underlyings: set[str] = frozenset(),
) -> None:
    """Sell the shares the sleeve holds from assignments, or buy them back if it is short.
    Nothing is sold for an underlying whose broken condor still has legs open: a short call left
    without its shares would be naked.

    One sale per symbol at a time. A new sale waits for the earlier one to finish and to be
    recorded in the sleeve ledger, so the same shares are never offered twice.
    """
    if not owned_rows:
        return
    since = (now - timedelta(days=5)).isoformat()
    sleeve_orders = [
        order for order in client.stock_orders_since(since)
        if str(order.get("client_order_id") or "").startswith("optstk-")
    ]
    filled = sleeve_ledger.filled_by_order(journal)
    session_date = now.astimezone(_US_EQUITY_TZ).date()
    for row in owned_rows:
        symbol = str(row.get("symbol") or "").upper()
        shares = float(row.get("qty") or 0)
        quantity = int(abs(shares))
        if not symbol or quantity <= 0:
            continue
        side = "sell" if shares > 0 else "buy"
        result = {"kind": sleeve_ledger.SHARE_SALE_KIND, "underlying": symbol, "side": side, "quantity": quantity, "approved": False}
        if symbol in blocked_underlyings:
            result["reason"] = "the condor on this underlying still has legs open"
            lifecycle_decisions.append(result)
            continue
        mine = [order for order in sleeve_orders if str(order.get("symbol") or "").upper() == symbol]
        if any(str(order.get("status") or "").lower() not in _TERMINAL_ORDER_STATUSES for order in mine):
            result["reason"] = "an earlier share sale for this symbol is still open"
            lifecycle_decisions.append(result)
            continue
        if any(float(order.get("filled_qty") or 0) > filled.get(str(order.get("id")), 0.0) + 1e-9 for order in mine):
            result["reason"] = "an earlier share sale has fills not yet in the sleeve ledger"
            lifecycle_decisions.append(result)
            continue
        identity = f"{account_id}:{session_date}:{sleeve_ledger.SHARE_SALE_KIND}:{symbol}:{side}:{quantity}"
        client_order_id = "optstk-" + hashlib.sha256(identity.encode()).hexdigest()[:30]
        if any(str(order.get("client_order_id") or "") == client_order_id for order in mine):
            result["reason"] = "this share sale already has an order intent"
            lifecycle_decisions.append(result)
            continue
        try:
            bid, ask = client.stock_bid_ask(symbol)
        except Exception as exc:
            result["reason"] = f"no usable quote: {type(exc).__name__}"
            lifecycle_decisions.append(result)
            continue
        limit = bid * (1 - _SHARE_SALE_BAND) if side == "sell" else ask * (1 + _SHARE_SALE_BAND)
        payload = {
            "symbol": symbol,
            "qty": str(quantity),
            "side": side,
            "type": "limit",
            "limit_price": f"{limit:.2f}",
            "time_in_force": "day",
            "client_order_id": client_order_id,
        }
        base = {
            "kind": sleeve_ledger.SHARE_SALE_KIND,
            "client_order_id": client_order_id,
            "underlying": symbol,
            "order": payload,
            "owned_shares": shares,
            "bid": bid,
            "ask": ask,
        }
        result.update({
            "approved": True,
            "order": payload,
            "status": "dry_run" if not submit else "submitting",
        })
        if submit:
            journal.append("orders", {**base, "status": "submitting"})
            response = client.submit_order(payload, multiplier=1.0)
            result["broker_order"] = response
            result["status"] = str(response.get("status") or "accepted").lower()
            journal.append("orders", {**base, "status": "submitted", "broker_response": response})
        else:
            journal.append("orders", {**base, "status": "dry_run"})
        lifecycle_decisions.append(result)


def _daily_order_count(orders: list[dict], now: datetime) -> int:
    count = 0
    for order in orders:
        raw = order.get("submitted_at") or order.get("created_at")
        if not raw:
            continue
        try:
            stamp = datetime.fromisoformat(str(raw).replace("Z", "+00:00"))
            if stamp.tzinfo is None:
                continue
            if stamp.astimezone(_US_EQUITY_TZ).date() == now.astimezone(_US_EQUITY_TZ).date():
                if str(order.get("status", "")).lower() not in {"rejected", "expired"}:
                    count += 1
        except ValueError:
            continue
    return count


@_serialized_options_account
def run_paper_cycle(
    *,
    submit: bool = False,
    config_path: str | Path | None = None,
    options_client: OptionsPaperClient | None = None,
    algo_client: AlgoAlpaca | None = None,
    now: datetime | None = None,
) -> dict:
    config = load_options_config(config_path)
    if not config.get("enabled", True):
        raise RuntimeError("options paper route is disabled in config")
    now = now or datetime.now(timezone.utc)
    if now.tzinfo is None or now.utcoffset() is None:
        raise ValueError("cycle time must be timezone-aware")
    session_date = now.astimezone(_US_EQUITY_TZ).date().isoformat()
    client = options_client or OptionsPaperClient()
    # Once per session, before scanning. Failures fall back to cached or configured inputs.
    session_day = datetime.fromisoformat(session_date).date()
    market_refresh = refresh_market_inputs(config, today=session_day)
    dividend_refresh = refresh_dividend_yields(
        configured_dividend_symbols(config), as_of=session_day,
        headers=getattr(client, "headers", None) or {},
    )
    market_inputs = MarketInputs(config)
    account = client.verify_account()
    algo = algo_client or AlgoAlpaca()
    algo_account = algo.account()
    if str(account.get("id") or account.get("account_number")) != str(algo_account.get("id") or algo_account.get("account_number")):
        raise RuntimeError("Options and Equity API credentials must resolve to the shared paper account")
    account_equity = _safe_number(account.get("equity"))
    if account_equity <= 0:
        raise RuntimeError("shared account equity is unavailable for options risk checks")
    # Trading level may be intentionally downgraded below approval level.
    trading_level_raw = account.get("options_trading_level")
    approved_level_raw = account.get("options_approved_level")
    active_level_raw = trading_level_raw if trading_level_raw is not None else approved_level_raw
    option_level = int(_safe_number(active_level_raw, -1.0)) if active_level_raw is not None else None
    approved_level = int(_safe_number(approved_level_raw, -1.0)) if approved_level_raw is not None else None
    option_positions_all = client.positions()
    open_orders = client.orders("open")
    all_orders = client.orders("all")
    entries_today = _daily_order_count(all_orders, now)
    feed = str(config["market_data_feed"])
    provider = AlpacaOptionDataProvider(
        client,
        feed=feed,
        max_quote_age_seconds=int(config["max_quote_age_seconds"]),
        rate=float(config["rate"]),
        dividend_yield=float(config["dividend_yield"]),
        market_inputs=market_inputs,
    )
    journal = OptionsJournal(client.account_id)
    # The sleeve's own equity: its base plus its P&L. Risk limits are sized on it, not on the account.
    sleeve_state = sleeve_ledger.state(
        client, account_equity=account_equity, share=float(config["sleeve"]["account_share"]), now=now, journal=journal,
    )
    options_sleeve_equity = sleeve_state["equity"]
    previous_sleeve_equity = previous_close_equity(client.account_id)
    options_daily_pnl_pct = (
        (options_sleeve_equity - previous_sleeve_equity) / previous_sleeve_equity
        if previous_sleeve_equity and previous_sleeve_equity > 0 else None
    )
    for order in all_orders:
        filled_qty = _safe_number(order.get("filled_qty"))
        client_order_id = str(order.get("client_order_id") or "")
        if filled_qty <= 0 or not client_order_id or journal.contains("fills", "client_order_id", client_order_id):
            continue
        journal.append("fills", {
            "source": "broker_reconciliation",
            "order_id": order.get("id"),
            "client_order_id": client_order_id,
            "status": order.get("status"),
            "filled_qty": order.get("filled_qty"),
            "filled_avg_price": order.get("filled_avg_price"),
            "legs": order.get("legs") or order.get("symbol"),
        })
    regime, volatility_state = _state_regime()
    candidates: list[tuple[object, OptionChain, list[tuple]]] = []
    diagnostics = {
        "regime": regime,
        "volatility_state": volatility_state,
        "options_trading_level": option_level,
        "options_approved_level": approved_level,
        "options_daily_pnl_pct": options_daily_pnl_pct,
    }
    diagnostics["options_entries_today"] = entries_today
    diagnostics["market_inputs"] = {"rate_refresh": market_refresh, "dividend_refresh": dividend_refresh}
    long_volatility_config = {
        **config["long_volatility"],
        "min_open_interest": config["long_volatility"].get("min_open_interest", config["min_open_interest"]),
        "regime_risk_multipliers": {
            **config.get("regime_risk_multipliers", {}),
            **config["long_volatility"].get("regime_risk_multipliers", {}),
            "volatile": config["long_volatility"].get("regime_risk_multipliers", {}).get(
                "volatile", config.get("regime_risk_multipliers", {}).get("volatile", 1.0),
            ),
        },
    }
    iv_history_bootstrap = {}
    if (
        long_volatility_config.get("enabled", True)
        and long_volatility_config.get("bootstrap_iv_history_from_theta", True)
    ):
        for symbol in _live_options_underlyings():
            try:
                iv_history_bootstrap[symbol] = seed_theta_iv_history(
                    journal,
                    symbol,
                    before_date=datetime.fromisoformat(session_date).date(),
                    config=long_volatility_config,
                    rate=float(config.get("rate", 0.04)),
                    dividend_yield=float(config.get("dividend_yield", 0.015)),
                    market_inputs=market_inputs,
                )
            except Exception as exc:
                iv_history_bootstrap[symbol] = {
                    "status": "error",
                    "underlying": symbol,
                    "error": type(exc).__name__,
                }
                LOG.warning("Options ThetaData IV-history bootstrap failed for %s: %s", symbol, type(exc).__name__)
    exclusive_long_volatility = bool(
        long_volatility_config.get("enabled")
        and long_volatility_config.get("mode") == "exclusive"
    )

    if config["vrp"].get("enabled", True) and not exclusive_long_volatility:
        vrp_config = config["vrp"]
        strategy_config = {
            **vrp_config,
            "max_quote_spread_pct": config["max_quote_spread_pct"],
            "min_open_interest": config["min_open_interest"],
            "regime_risk_multipliers": config.get("regime_risk_multipliers", {}),
        }
        vrp_underlyings = _live_options_underlyings()
        vrp_diagnostics = {"underlyings": {}, "max_entries_per_day": vrp_config.get("max_entries_per_day", 1), "feed": feed}
        for symbol in vrp_underlyings:
            symbol = str(symbol).upper()
            try:
                vrp_chain = provider.get_chain(
                    symbol,
                    as_of=now,
                    min_dte=int(vrp_config["min_dte"]),
                    max_dte=int(vrp_config["max_dte"]),
                )
                closes = provider.underlying_closes(
                    symbol,
                    as_of=now,
                    sessions=int(vrp_config["realized_lookback_sessions"]) + 1,
                )
                signal = VolatilityRiskPremiumStrategy(strategy_config).generate(
                    OptionsStrategyContext(vrp_chain, closes, regime, volatility_state, as_of=now),
                )
                if signal:
                    structure = replace(
                        signal.structure,
                        metadata={**signal.structure.metadata, "underlying_spot": vrp_chain.spot},
                    )
                    candidates.append((replace(signal, structure=structure), vrp_chain, closes))
                vrp_diagnostics["underlyings"][symbol] = {
                    "chain_contracts": len(vrp_chain.contracts),
                    "signal": signal is not None,
                }
            except Exception as exc:
                vrp_diagnostics["underlyings"][symbol] = {
                    "signal": False,
                    "error": type(exc).__name__,
                }
                LOG.warning("Options VRP could not evaluate %s: %s", symbol, type(exc).__name__)
        diagnostics["vrp"] = vrp_diagnostics

    directional_config = {
        **config["directional_overlay"],
        "regime_risk_multipliers": config.get("regime_risk_multipliers", {}),
    }
    directional_underlyings = _live_options_underlyings()
    directional_signals, directional_source_diagnostics = _load_directional_equity_signals(
        config=directional_config, now=now, selected_underlyings=directional_underlyings,
    ) if directional_config.get("enabled", False) else ({}, {
        "source": "algo_state.strategy_portfolio.last_signals",
        "underlyings": directional_underlyings,
        "status": "disabled",
        "selected_symbols": [],
        "candidate_count": 0,
    })
    directional_diagnostics = {
        **directional_source_diagnostics,
        "enabled": bool(directional_config.get("enabled")),
        "signal": False,
        "chain_contracts": 0,
        "feed": feed,
    }
    if directional_config.get("enabled", False) and not exclusive_long_volatility:
        directional_diagnostics["per_underlying"] = {}
        for symbol, equity_signal in sorted(directional_signals.items()):
            symbol_diagnostics = {
                "signal_confidence": equity_signal.get("confidence"),
                "source_signal_strategy": equity_signal.get("strategy"),
                "chain_contracts": 0,
                "signal": False,
            }
            try:
                chain = provider.get_chain(
                    symbol,
                    as_of=now,
                    min_dte=int(directional_config["min_dte"]),
                    max_dte=int(directional_config["max_dte"]),
                )
                strategy = DirectionalOverlayStrategy(directional_config)
                signal = strategy.generate(OptionsStrategyContext(
                    chain,
                    (),
                    regime,
                    volatility_state,
                    equity_signals={symbol: equity_signal},
                    as_of=now,
                ))
                symbol_diagnostics["chain_contracts"] = len(chain.contracts)
                symbol_diagnostics["signal"] = signal is not None
                if signal:
                    structure = replace(
                        signal.structure,
                        metadata={**signal.structure.metadata, "underlying_spot": chain.spot},
                    )
                    candidates.append((replace(signal, structure=structure), chain, []))
            except Exception as exc:
                symbol_diagnostics["chain_error"] = type(exc).__name__
                LOG.warning("Options directional overlay could not build %s: %s", symbol, type(exc).__name__)
            directional_diagnostics["per_underlying"][symbol] = symbol_diagnostics
        directional_diagnostics["chain_contracts"] = sum(
            int(row["chain_contracts"])
            for row in directional_diagnostics["per_underlying"].values()
        )
        directional_diagnostics["signal"] = any(
            bool(row["signal"]) for row in directional_diagnostics["per_underlying"].values()
        )
    elif exclusive_long_volatility and directional_config.get("enabled", False):
        directional_diagnostics["status"] = "disabled_by_exclusive_long_volatility_mode"
    diagnostics["directional_overlay"] = directional_diagnostics

    long_volatility_diagnostics = {
        "enabled": bool(long_volatility_config.get("enabled")),
        "underlyings": {},
        "history_bootstrap": iv_history_bootstrap,
    }
    if long_volatility_config.get("enabled", True):
        history_rows = journal.rows("iv_history")
        lookback = int(long_volatility_config.get("iv_percentile_lookback_sessions", 252))
        minimum_samples = int(long_volatility_config.get("iv_rank_min_samples", 20))
        long_volatility_underlyings = _live_options_underlyings()
        sleeve = LongVolatilitySleeve({**long_volatility_config, "underlyings": long_volatility_underlyings})
        for symbol in long_volatility_underlyings:
            try:
                style = long_volatility_config.get("exercise_style_by_underlying", {}).get(symbol, "american")
                chain = provider.get_chain(
                    symbol,
                    as_of=now,
                    min_dte=int(long_volatility_config["min_dte"]),
                    max_dte=int(long_volatility_config["max_dte"]),
                    exercise_style=style,
                )
                closes = provider.underlying_closes(
                    symbol,
                    as_of=now,
                    sessions=max(3, int(long_volatility_config.get("realized_lookback_sessions", 20)) + 1),
                )
                prior_by_date = {}
                prior_feed_by_date = {}
                for row in history_rows:
                    if str(row.get("underlying") or "").upper() != symbol:
                        continue
                    session = str(row.get("session_date") or "")
                    if session and session < session_date:
                        prior_by_date[session] = _safe_number(row.get("atm_iv"))
                        prior_feed_by_date[session] = str(row.get("feed") or "unknown")
                ranked_history = [
                    (session, value) for session, value in sorted(prior_by_date.items()) if value > 0
                ][-lookback:]
                prior_samples = [value for _session, value in ranked_history]
                history_sources = sorted({prior_feed_by_date.get(session, "unknown") for session, _value in ranked_history})
                current_atm_iv = atm_implied_volatility(chain, long_volatility_config)
                iv_percentile = historical_iv_percentile(
                    current_atm_iv, prior_samples, min_samples=minimum_samples,
                )
                if current_atm_iv is not None and not any(
                    str(row.get("underlying") or "").upper() == symbol
                    and str(row.get("session_date") or "") == session_date
                    for row in history_rows
                ):
                    journal.append("iv_history", {
                        "underlying": symbol,
                        "session_date": session_date,
                        "as_of": now.isoformat(),
                        "atm_iv": current_atm_iv,
                        "feed": chain.feed,
                    })
                    history_rows.append({"underlying": symbol, "session_date": session_date, "atm_iv": current_atm_iv})
                signal = sleeve.generate(OptionsStrategyContext(
                    chain=chain,
                    underlying_closes=closes,
                    regime=regime,
                    volatility_state=volatility_state,
                    as_of=now,
                    iv_percentile=iv_percentile,
                    iv_percentile_samples=len(prior_samples),
                    iv_percentile_source=(
                        "options_paper_journal_atm_iv:" + ",".join(history_sources)
                        if history_sources else "options_paper_journal_atm_iv"
                    ),
                ))
                if signal:
                    structure = replace(
                        signal.structure,
                        metadata={**signal.structure.metadata, "underlying_spot": chain.spot},
                    )
                    candidates.append((replace(signal, structure=structure), chain, closes))
                long_volatility_diagnostics["underlyings"][symbol] = {
                    "chain_contracts": len(chain.contracts),
                    "signal": signal is not None,
                    "iv_percentile": iv_percentile,
                    "iv_percentile_samples": len(prior_samples),
                    "iv_rank_warmup": len(prior_samples) < minimum_samples,
                    "iv_rank_available": iv_percentile is not None,
                    "atm_iv_available": current_atm_iv is not None,
                    "iv_percentile_sources": history_sources,
                    "feed": feed,
                    "chain_quality": list(chain.data_quality),
                }
            except Exception as exc:
                long_volatility_diagnostics["underlyings"][symbol] = {
                    "signal": False,
                    "chain_error": type(exc).__name__,
                }
                LOG.warning("Options long-volatility sleeve could not build %s: %s", symbol, type(exc).__name__)
    diagnostics["long_volatility"] = long_volatility_diagnostics

    recommendations, ai_status = _load_ai_recommendations(set(_live_options_underlyings()))
    event_config = {
        **config["llm_driven"],
        "regime_risk_multipliers": config.get("regime_risk_multipliers", {}),
    }
    min_confidence = float(event_config.get("min_llm_confidence", 0.80))
    eligible_recommendations = [
        recommendation
        for recommendation in recommendations.values()
        if recommendation.action in {"buy", "sell"}
        and recommendation.confidence / 100.0 >= min_confidence
    ]
    eligible_recommendations.sort(key=lambda item: (-item.confidence, item.ticker))
    max_symbols = max(0, int(event_config.get("max_symbols_per_cycle", 3)))
    selected_recommendations = eligible_recommendations[:max_symbols]
    diagnostics["llm_driven"] = {
        "signal_source": "llm_driven_briefing",
        "ai_signal_book": ai_status,
        "eligible_recommendations": len(eligible_recommendations),
        "selected_symbols": [item.ticker for item in selected_recommendations],
        "max_symbols_per_cycle": max_symbols,
    }
    event_regime_weight = regime_risk_multiplier(event_config, regime)
    diagnostics["llm_driven"]["regime_risk_multiplier"] = event_regime_weight
    if not exclusive_long_volatility and config["llm_driven"].get("enabled", True) and event_regime_weight > 0:
        strategy = LlmDrivenOptionsStrategy(event_config)
        event_errors = []
        for recommendation in selected_recommendations:
            symbol = recommendation.ticker
            try:
                chain = provider.get_chain(
                    symbol,
                    as_of=now,
                    min_dte=int(event_config.get("min_dte", 3)),
                    max_dte=int(event_config.get("max_dte", 35)),
                )
                signal = strategy.generate(
                    OptionsStrategyContext(
                        chain,
                        (),
                        regime,
                        volatility_state,
                        event_recommendations={symbol: recommendation},
                        as_of=now,
                    ),
                )
                if signal:
                    structure = replace(signal.structure, metadata={**signal.structure.metadata, "underlying_spot": chain.spot})
                    candidates.append((replace(signal, structure=structure), chain, []))
            except Exception as exc:
                event_errors.append({"underlying": symbol, "error": type(exc).__name__})
                LOG.warning("Options LLM sleeve could not build %s from LLM briefing: %s", symbol, type(exc).__name__)
        diagnostics["llm_driven"]["chain_errors"] = event_errors
    elif event_regime_weight <= 0:
        diagnostics["llm_driven"]["entries_disabled_for_regime"] = True

    open_option_order_exposure = [
        order for order in open_orders
        if str(order.get("asset_class") or "us_option") == "us_option"
    ]
    pending_position_rows, pending_order_count, pending_order_symbols, pending_order_errors = (
        _pending_open_option_positions(open_option_order_exposure)
    )
    if pending_order_errors:
        raise RuntimeError("cannot risk-size pending options orders: " + "; ".join(pending_order_errors))

    # A flat options account may be used immediately; existing unrecognized
    # holdings and pending opening orders must be priced before new entries.
    sleeves = _sleeve_by_symbol(journal)
    options_positions, position_audit, existing_structures, data_quality = _option_position_exposures(
        client, option_positions_all, as_of=now, feed=feed, config=config,
        maintenance_margin=_safe_number(account.get("maintenance_margin")),
        market_inputs=market_inputs, sleeve_by_symbol=sleeves,
    )
    pending_options_positions, _pending_audit, _pending_structure_count, pending_data_quality = (
        _option_position_exposures(
            client, pending_position_rows, as_of=now, feed=feed, config=config,
            maintenance_margin=0.0, market_inputs=market_inputs, sleeve_by_symbol=sleeves,
        )
    )
    diagnostics["pending_open_option_orders"] = {
        "count": pending_order_count,
        "symbols": sorted(pending_order_symbols),
    }
    option_account_stock_exposures = _stock_position_exposures(client, sleeve_state["owned_rows"])
    data_quality.extend(pending_data_quality)
    if data_quality:
        raise RuntimeError("cannot value current option holdings: " + "; ".join(data_quality))
    # Use broker account maintenance margin as a conservative fallback for the
    # current book; broker margin remains the final authority.
    cost_model = OptionsCostModel(**config.get("costs", {}))
    manager = PortfolioRiskManager(config["risk"], cost_model)
    staged_options = [*options_positions, *pending_options_positions]
    staged_structures = existing_structures + pending_order_count
    decisions = []
    submitted_exposure = []
    account_id = str(account.get("id") or account.get("account_number") or client.account_id)
    assignments = []
    try:
        assignments = client.recent_option_activities(after=(now.date() - timedelta(days=5)).isoformat())
    except Exception as exc:
        diagnostics["assignment_activity"] = {"available": False, "error": type(exc).__name__}
    for event in assignments:
        journal.append("assignment_events", {"broker_activity": event})
    simulated_assignments = [
        row["simulated_assignment"]
        for row in position_audit
        if row.get("simulated_assignment") is not None
    ]
    for event in simulated_assignments:
        journal.append("assignment_events", {"simulation": event})
    mark_attributions = _position_attributions(journal, position_audit, now)
    journal.append("greeks", {
        "kind": "open_positions", "positions": position_audit,
        "regime": regime, "pnl_attribution_since_previous_mark": mark_attributions,
    })

    long_vol_exit_plans = _long_volatility_exit_plans(
        journal=journal,
        broker_orders=all_orders,
        positions=option_positions_all,
        position_audit=position_audit,
        now=now,
        volatility_state=volatility_state,
        config=long_volatility_config,
        slippage_per_contract=float(config.get("costs", {}).get("slippage_per_contract_usd", 5.0)),
    )
    managed_long_vol_underlyings = set()
    lifecycle_decisions = []
    for plan in long_vol_exit_plans:
        underlying = str(plan.get("underlying") or "").upper()
        if underlying:
            managed_long_vol_underlyings.add(underlying)
        journal.append("strategy_greeks", {
            "kind": "long_volatility_position_mark",
            "entry_client_order_id": plan["entry_client_order_id"],
            "underlying": underlying,
            "structure_id": plan.get("structure_id"),
            "regime": regime,
            "entry_regime": plan.get("entry_regime"),
            "entry_iv_percentile": plan.get("entry_iv_percentile"),
            "entry_debit": plan["entry_debit"],
            "current_value_at_bid": plan["current_value"],
            "greek_path_point": plan["greek_path_point"],
            "exit_reason": plan["exit_reason"],
        })
        if not plan["exit_reason"]:
            continue
        identity = (
            f"{account_id}:{now.astimezone(_US_EQUITY_TZ).date()}:long_vol_exit:"
            f"{plan['entry_client_order_id']}:{plan['exit_reason']}"
        )
        exit_client_order_id = "optx-" + hashlib.sha256(identity.encode()).hexdigest()[:30]
        prior_intent = journal.latest_matching("orders", "client_order_id", exit_client_order_id)
        prior_broker_order = next(
            (order for order in all_orders if str(order.get("client_order_id") or "") == exit_client_order_id),
            None,
        )
        result = {
            "kind": "long_volatility_exit",
            "underlying": underlying,
            "structure_id": plan.get("structure_id"),
            "entry_client_order_id": plan["entry_client_order_id"],
            "client_order_id": exit_client_order_id,
            "exit_reason": plan["exit_reason"],
            "entry_reason": plan.get("entry_reason"),
            "entry_debit": plan["entry_debit"],
            "current_value_at_bid": plan["current_value"],
            "greek_path_point": plan["greek_path_point"],
            "approved": False,
        }
        if prior_broker_order or (prior_intent is not None and (not submit or prior_intent.get("status") != "dry_run")):
            result["reason"] = "this long-volatility exit already has an order intent"
        else:
            close_payload = {**plan["order"], "client_order_id": exit_client_order_id}
            result.update({"approved": True, "order": close_payload, "status": "dry_run" if not submit else "submitting"})
            if submit:
                journal.append("orders", {
                    "kind": "long_volatility_exit",
                    "status": "submitting",
                    "client_order_id": exit_client_order_id,
                    "entry_client_order_id": plan["entry_client_order_id"],
                    "order": close_payload,
                    "exit_reason": plan["exit_reason"],
                    "mark": plan,
                })
                response = client.submit_order(close_payload)
                result["broker_order"] = response
                result["status"] = str(response.get("status") or "accepted").lower()
                journal.append("orders", {
                    "kind": "long_volatility_exit",
                    "status": "submitted",
                    "client_order_id": exit_client_order_id,
                    "entry_client_order_id": plan["entry_client_order_id"],
                    "order": close_payload,
                    "broker_response": response,
                    "exit_reason": plan["exit_reason"],
                    "mark": plan,
                })
            else:
                journal.append("orders", {
                    "kind": "long_volatility_exit",
                    "status": "dry_run",
                    "client_order_id": exit_client_order_id,
                    "entry_client_order_id": plan["entry_client_order_id"],
                    "order": close_payload,
                    "exit_reason": plan["exit_reason"],
                    "mark": plan,
                })
        lifecycle_decisions.append(result)

    directional_overlay_exit_plans = _directional_overlay_exit_plans(
        journal=journal,
        broker_orders=all_orders,
        positions=option_positions_all,
        position_audit=position_audit,
        now=now,
        config=directional_config,
        slippage_per_contract=float(config.get("costs", {}).get("slippage_per_contract_usd", 5.0)),
    )
    managed_directional_underlyings = _process_exit_plans(
        directional_overlay_exit_plans,
        kind=DIRECTIONAL_EXIT_KIND,
        mark_kind="directional_overlay_position_mark",
        label="directional-overlay",
        account_id=account_id,
        now=now,
        journal=journal,
        all_orders=all_orders,
        client=client,
        submit=submit,
        lifecycle_decisions=lifecycle_decisions,
    )
    vrp_exit_plans = _vrp_exit_plans(
        journal=journal,
        broker_orders=all_orders,
        positions=option_positions_all,
        position_audit=position_audit,
        now=now,
        config=config["vrp"],
        slippage_per_contract=float(config.get("costs", {}).get("slippage_per_contract_usd", 5.0)),
    )
    managed_vrp_underlyings = _process_exit_plans(
        vrp_exit_plans,
        kind=VRP_EXIT_KIND,
        mark_kind="vrp_position_mark",
        label="VRP",
        account_id=account_id,
        now=now,
        journal=journal,
        all_orders=all_orders,
        client=client,
        submit=submit,
        lifecycle_decisions=lifecycle_decisions,
    )

    # The volatile-regime sleeve gets first claim on an underlying; open sleeve
    # positions are managed before new strategy entries are considered.
    candidates.sort(key=lambda entry: (
        0 if entry[0].strategy == LongVolatilitySleeve.strategy_id
        else 1 if entry[0].strategy == LlmDrivenOptionsStrategy.strategy_id
        else 2 if entry[0].strategy == DirectionalOverlayStrategy.strategy_id
        else 3,
        -float(entry[0].confidence or 0.0)
        if entry[0].strategy in {"options_vrp", DirectionalOverlayStrategy.strategy_id}
        else 0.0,
        entry[0].underlying,
    ))
    assignment_plans, broken_condors = _vrp_assignment_close_plans(
        journal=journal,
        positions=option_positions_all,
        position_audit=position_audit,
        now=now,
        slippage_per_contract=float(config.get("costs", {}).get("slippage_per_contract_usd", 5.0)),
    )
    managed_assignment_underlyings = _process_exit_plans(
        assignment_plans,
        kind=VRP_ASSIGNMENT_KIND,
        mark_kind="vrp_assignment_mark",
        label="VRP assignment",
        account_id=account_id,
        now=now,
        journal=journal,
        all_orders=all_orders,
        client=client,
        submit=submit,
        lifecycle_decisions=lifecycle_decisions,
    )
    _owned_share_sales(
        client=client,
        journal=journal,
        account_id=account_id,
        owned_rows=sleeve_state["owned_rows"],
        now=now,
        submit=submit,
        lifecycle_decisions=lifecycle_decisions,
        blocked_underlyings=broken_condors | managed_assignment_underlyings,
    )
    seen_underlyings = set(managed_long_vol_underlyings) | managed_directional_underlyings | managed_vrp_underlyings
    decisions = lifecycle_decisions
    vrp_entry_intents_today = {}
    for row in journal.rows("orders"):
        signal = row.get("signal") or {}
        if signal.get("strategy") != "options_vrp":
            continue
        stamp_raw = signal.get("created_at") or row.get("logged_at")
        try:
            stamp = datetime.fromisoformat(str(stamp_raw).replace("Z", "+00:00"))
            if stamp.tzinfo is None or stamp.astimezone(_US_EQUITY_TZ).date().isoformat() != session_date:
                continue
        except (TypeError, ValueError):
            continue
        client_order_id = str(row.get("client_order_id") or "")
        if client_order_id:
            vrp_entry_intents_today[client_order_id] = True
    vrp_entries_today = len(vrp_entry_intents_today)
    long_vol_entry_intents_today = {}
    for row in journal.rows("orders"):
        signal = row.get("signal") or {}
        if signal.get("strategy") != LongVolatilitySleeve.strategy_id or row.get("kind") == "long_volatility_exit":
            continue
        stamp_raw = signal.get("created_at") or row.get("logged_at")
        try:
            stamp = datetime.fromisoformat(str(stamp_raw).replace("Z", "+00:00"))
            if stamp.tzinfo is None or stamp.astimezone(_US_EQUITY_TZ).date().isoformat() != session_date:
                continue
        except (TypeError, ValueError):
            continue
        client_order_id = str(row.get("client_order_id") or "")
        if client_order_id:
            long_vol_entry_intents_today[client_order_id] = True
    long_vol_entries_today = len(long_vol_entry_intents_today)
    directional_entry_intents_today = {}
    for row in journal.rows("orders"):
        signal = row.get("signal") or {}
        if (
            signal.get("strategy") != DirectionalOverlayStrategy.strategy_id
            or row.get("kind") == "directional_overlay_exit"
            or (submit and str(row.get("status") or "").lower() == "dry_run")
        ):
            continue
        stamp_raw = signal.get("created_at") or row.get("logged_at")
        try:
            stamp = datetime.fromisoformat(str(stamp_raw).replace("Z", "+00:00"))
            if stamp.tzinfo is None or stamp.astimezone(_US_EQUITY_TZ).date().isoformat() != session_date:
                continue
        except (TypeError, ValueError):
            continue
        client_order_id = str(row.get("client_order_id") or "")
        if client_order_id:
            directional_entry_intents_today[client_order_id] = True
    directional_entries_today = len(directional_entry_intents_today)
    # Close history is the sleeve's own equity series, so the drawdown is the sleeve's drawdown.
    options_drawdown_pct = _rolling_drawdown_pct(
        account_id, options_sleeve_equity, int(config["risk"]["rolling_drawdown_sessions"]),
    )
    for signal, chain, _closes in candidates:
        if (
            signal.strategy == "options_vrp"
            and vrp_entries_today >= int(config["vrp"].get("max_entries_per_day", 1))
        ):
            decisions.append({"signal": signal.to_dict(), "approved": False, "reason": "VRP daily entry limit reached"})
            continue
        if (
            signal.strategy == LongVolatilitySleeve.strategy_id
            and long_vol_entries_today >= int(long_volatility_config.get("max_entries_per_day", 1))
        ):
            decisions.append({"signal": signal.to_dict(), "approved": False, "reason": "long-volatility daily entry limit reached"})
            continue
        max_drawdown_pct = float(config["risk"]["max_rolling_drawdown_pct"])
        if options_drawdown_pct is not None and options_drawdown_pct >= max_drawdown_pct:
            decisions.append({
                "signal": signal.to_dict(),
                "approved": False,
                "reason": "options rolling drawdown limit reached",
                "options_drawdown_pct": options_drawdown_pct,
            })
            continue
        if entries_today >= int(config["risk"]["max_entries_per_day"]):
            decisions.append({"signal": signal.to_dict(), "approved": False, "reason": "options daily entry limit reached"})
            continue
        if signal.underlying in seen_underlyings:
            decisions.append({"signal": signal.to_dict(), "approved": False, "reason": "another options sleeve already proposed this underlying"})
            continue
        seen_underlyings.add(signal.underlying)
        identity = (
            f"{account_id}:{now.astimezone(_US_EQUITY_TZ).date()}:{signal.strategy}:"
            f"{signal.structure.structure_id}:{signal.event_id or ''}"
        )
        client_order_id = "opt-" + hashlib.sha256(identity.encode()).hexdigest()[:32]
        prior_order = next(
            (order for order in all_orders if str(order.get("client_order_id") or "") == client_order_id),
            None,
        )
        prior_intent = journal.latest_matching("orders", "client_order_id", client_order_id)
        journal_blocks_retry = prior_intent is not None and (
            not submit or prior_intent.get("status") != "dry_run"
        )
        if prior_order is not None or journal_blocks_retry:
            result = {
                "signal": signal.to_dict(),
                "approved": False,
                "reason": "this signal already has an order intent for the current options session",
                "client_order_id": client_order_id,
                "existing_order": prior_order,
            }
            decisions.append(result)
            journal.append("decisions", result)
            continue
        if any(
            str(position.get("symbol") or "").upper() in {leg.contract.symbol for leg in signal.structure.legs}
            for position in [*option_positions_all, *pending_position_rows]
        ):
            decisions.append({"signal": signal.to_dict(), "approved": False, "reason": "one or more target contracts are already held"})
            continue
        required_level = 3 if len(signal.structure.legs) > 1 else 2
        if option_level is not None and option_level < required_level:
            decisions.append({
                "signal": signal.to_dict(),
                "approved": False,
                "reason": f"options account level {option_level} is below required level {required_level}",
            })
            continue
        buying_power = _safe_number(account.get("options_buying_power", account.get("buying_power")), math.inf)
        decision = manager.size_and_validate(
            signal,
            options_equity=options_sleeve_equity,
            options_equity_positions=option_account_stock_exposures,
            option_positions=staged_options,
            existing_option_structures=staged_structures,
            options_buying_power=buying_power,
        )
        result = {
            "signal": signal.to_dict(),
            "approved": decision.approved,
            "contracts": decision.contracts,
            "reason": decision.reason,
            "risk_per_structure": decision.risk_per_structure,
            "total_risk": decision.total_risk,
            "margin_after": decision.margin_after,
            "order_limit_price": decision.order_limit_price,
            "projected_risk": decision.projected_risk,
        }
        if decision.approved:
            payload = _order_payload(signal, decision.contracts, decision.order_limit_price, client_order_id)
            result["order"] = payload
            result["estimated_costs"] = cost_model.estimate(signal.structure, decision.contracts)
            if submit:
                journal.append("orders", {
                    "status": "submitting",
                    "client_order_id": client_order_id,
                    "order": payload,
                    "signal": signal.to_dict(),
                    "estimated_costs": result["estimated_costs"],
                })
                response = client.submit_order(payload)
                result["broker_order"] = response
                journal.append("orders", {
                    "client_order_id": client_order_id,
                    "order": payload,
                    "broker_response": response,
                    "estimated_costs": result["estimated_costs"],
                    "signal": signal.to_dict(),
                })
                if str(response.get("status", "")).lower() == "filled":
                    journal.append("fills", {
                        "order_id": response.get("id"),
                        "client_order_id": client_order_id,
                        "filled_qty": response.get("filled_qty"),
                        "filled_avg_price": response.get("filled_avg_price"),
                        "legs": payload.get("legs") or [payload.get("symbol")],
                    })
                submitted_exposure.append(manager._candidate_exposure(signal.structure, decision.contracts))
            else:
                journal.append("orders", {
                    "status": "dry_run",
                    "client_order_id": client_order_id,
                    "order": payload,
                    "signal": signal.to_dict(),
                    "estimated_costs": result["estimated_costs"],
                })
            # Reserve candidate capacity in this scan even in dry-run mode so
            # simultaneous sleeves see one another in the shared risk book.
            staged_options.append(manager._candidate_exposure(signal.structure, decision.contracts))
            staged_structures += 1
            entries_today += 1
            if signal.strategy == "options_vrp":
                vrp_entries_today += 1
            if signal.strategy == LongVolatilitySleeve.strategy_id:
                long_vol_entries_today += 1
            if signal.strategy == DirectionalOverlayStrategy.strategy_id:
                directional_entries_today += 1
        decisions.append(result)
        journal.append("decisions", result)

    # Keep a per-account record of every successful scan, including cycles
    # where no sleeve generated a signal. This lets status reports distinguish
    # an idle strategy from an options runner that never executed.
    journal.append("decisions", {
        "kind": "cycle_summary",
        "status": "signals_evaluated" if decisions else "no_signal",
        "candidate_count": len(candidates),
        "decision_count": len(decisions),
        "approved_count": sum(bool(row.get("approved")) for row in decisions),
        "submitted_count": sum(bool((row.get("broker_order") or {}).get("id")) for row in decisions),
        "dry_run": not submit,
        "regime": regime,
        "volatility_state": volatility_state,
        "diagnostics": diagnostics,
    })
    journal.append("orders", {
        "kind": "cycle_summary",
        "status": "cycle_no_order" if not any(row.get("order") for row in decisions) else "cycle_order_intent_recorded",
        "candidate_count": len(candidates),
        "decision_count": len(decisions),
        "approved_count": sum(bool(row.get("approved")) for row in decisions),
        "submitted_count": sum(bool((row.get("broker_order") or {}).get("id")) for row in decisions),
        "dry_run": not submit,
        "regime": regime,
        "volatility_state": volatility_state,
    })

    # Record account and option marks every run. This summary is option-account
    # only in the shared snapshot; equity risk is added when the coordinator reads it.
    published_rows = [*options_positions, *pending_options_positions, *option_account_stock_exposures]
    if submit:
        published_rows.extend(submitted_exposure)
    stress_kwargs = {
        "stress_spot_shocks": config["risk"]["stress_spot_shocks"],
        "stress_iv_shock": float(config["risk"]["stress_iv_shock"]),
    }
    option_only = summarize_portfolio(
        options_equity=options_sleeve_equity,
        positions=published_rows,
        data_quality=data_quality,
        **stress_kwargs,
    )
    publish_risk_snapshot(option_only, account_id=account_id)
    full_summary = summarize_portfolio(
        options_equity=options_sleeve_equity,
        positions=published_rows,
        data_quality=data_quality,
        **stress_kwargs,
    )
    daily = {
        "account_id": account_id,
        "dry_run": not submit,
        "regime": regime,
        "volatility_state": volatility_state,
        "options_equity": options_sleeve_equity,
        "options_daily_pnl_pct": options_daily_pnl_pct,
        "summary": full_summary.to_dict(),
        "options_account_summary": option_only.to_dict(),
        "decisions": decisions,
        "open_option_positions": position_audit,
        "pnl_attribution_since_previous_mark": mark_attributions,
        "assignment_activities": assignments,
        "simulated_assignment_scenarios": simulated_assignments,
        "data_quality": data_quality,
        "diagnostics": diagnostics,
    }
    journal.append("risk_daily", daily)
    return daily


def main() -> int:
    parser = argparse.ArgumentParser(description="Options paper sleeve; dry-run by default")
    parser.add_argument("--submit", action="store_true", help="send approved orders to Alpaca paper trading")
    parser.add_argument("--config", type=Path, help="JSON config override (defaults to data/options/config.json)")
    args = parser.parse_args()
    logging.basicConfig(level=logging.INFO, format="%(asctime)s [options.paper] %(levelname)s %(message)s")
    try:
        report = run_paper_cycle(submit=args.submit, config_path=args.config)
    except Exception as exc:
        print(json.dumps({"ok": False, "error": f"{type(exc).__name__}: {exc}"}, indent=2))
        return 2
    print(json.dumps(report, indent=2, default=lambda value: value.isoformat() if hasattr(value, "isoformat") else str(value)))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
