"""Quasi-production historical replay for ``pullback_candidate``.

Reads split-adjusted Alpaca SIP 5-minute bars without contacting a broker. It
models next-bar limit entries, confidence-sized adds, a 20% sideways trim, and
a full exit on a 5% profit spike during the first regular-session hour. Its add
gate also preserves the former one-session wait for historical comparability.
"""

from __future__ import annotations

import argparse
from collections import defaultdict
from datetime import datetime, time
import json
import math
from pathlib import Path
import sqlite3
import statistics
from zoneinfo import ZoneInfo

from smart import factors, pullback_candidate as candidate


ET = ZoneInfo("America/New_York")
SLIP = candidate.EXECUTION_SLIPPAGE_BPS / 10_000
SEC_SELL_FEE_RATE = 0.00002060
FINRA_TAF_PER_SHARE = 0.000195
FINRA_TAF_MAX_PER_ORDER = 9.79
CAT_PER_SHARE = 0.000003


def _ceil_cent(amount: float) -> float:
    return math.ceil(max(0.0, amount) * 100 - 1e-10) / 100


def _buy_fees(price: float, quantity: int) -> float:
    """Estimate the Alpaca pass-through CAT fee for an equity purchase."""
    return _ceil_cent(price * quantity * CAT_PER_SHARE)


def _sell_fees(price: float, quantity: int) -> float:
    """Estimate SEC, FINRA TAF, and CAT pass-through fees on an equity sale."""
    sec_fee = _ceil_cent(price * quantity * SEC_SELL_FEE_RATE)
    taf = min(FINRA_TAF_MAX_PER_ORDER, _ceil_cent(min(quantity, 50_205) * FINRA_TAF_PER_SHARE))
    cat = _ceil_cent(quantity * CAT_PER_SHARE)
    return sec_fee + taf + cat


def load_sip_5m(db_path: str | Path, *, start: str, end: str) -> list[dict]:
    """Load a bounded, indexed Smart market-bar slice using a read-only connection."""
    path = Path(db_path).resolve()
    connection = sqlite3.connect(f"file:{path}?mode=ro&immutable=1", uri=True)
    try:
        rows = connection.execute(
            """
            SELECT timestamp, open, high, low, close, volume
            FROM market_bar
            WHERE feed = ? AND adjustment = ? AND timeframe = ? AND symbol = ?
              AND timestamp >= ? AND timestamp < ?
            ORDER BY timestamp
            """,
            ("sip", "split", "5Min", "SPCX", start, end),
        ).fetchall()
    finally:
        connection.close()
    return [
        {"t": row[0], "o": row[1], "h": row[2], "l": row[3], "c": row[4], "v": row[5]}
        for row in rows
    ]


def _regular_sessions(bars: list[dict]) -> list[dict]:
    grouped: dict[str, list[dict]] = defaultdict(list)
    for bar in bars:
        stamp = datetime.fromisoformat(str(bar["t"]).replace("Z", "+00:00"))
        if stamp.tzinfo is None:
            raise ValueError("bar timestamp must include a timezone")
        local = stamp.astimezone(ET)
        if time(9, 30) <= local.time() < time(16, 0):
            grouped[local.date().isoformat()].append({**bar, "_local": local})

    sessions = []
    for day, rows in sorted(grouped.items()):
        rows.sort(key=lambda row: row["t"])
        # The IPO day is partial in this archive; do not treat it as a full session.
        if rows[0]["_local"].time() != time(9, 30):
            continue
        sessions.append({
            "date": day,
            "bars": rows,
            "high": max(float(row["h"]) for row in rows),
            "low": min(float(row["l"]) for row in rows),
            "close": float(rows[-1]["c"]),
            "volume": sum(float(row["v"]) for row in rows),
        })
    return sessions


def _equity(cash: float, position: dict | None, mark: float) -> float:
    if not position:
        return cash
    liquidation_price = mark * (1 - SLIP)
    net_proceeds = position["qty"] * liquidation_price - _sell_fees(liquidation_price, position["qty"])
    return cash + net_proceeds


def _buy(position: dict, qty: int, fill: float, fee: float, *, day_index: int) -> None:
    new_cost = position["cost_basis"] + qty * fill + fee
    position["qty"] += qty
    position["cost_basis"] = new_cost
    position["average_entry"] = new_cost / position["qty"]
    position["shares_bought"] += qty
    position["gross_buy_notional"] += qty * fill
    position["fees_paid"] += fee
    position["last_buy_price"] = fill
    position["last_trade_day_index"] = day_index


def _sell(position: dict, qty: int, fill: float, reason: str, fee: float, *, day_index: int) -> dict:
    qty = min(qty, position["qty"])
    basis = position["average_entry"] * qty
    realized = (fill - position["average_entry"]) * qty - fee
    position["qty"] -= qty
    position["cost_basis"] -= basis
    if position["qty"] == 0:
        position["cost_basis"] = 0.0
    position["shares_sold"] += qty
    position["realized_pnl"] += realized
    position["fees_paid"] += fee
    position["last_trade_day_index"] = day_index
    position["partial_trim_sold"] = position["partial_trim_sold"] or reason == "sideways_trim_1pct"
    position["exit_reasons"].append(reason)
    return {
        "side": "sell",
        "position_id": position["id"],
        "reason": reason,
        "qty": qty,
        "fill": fill,
        "fees_usd": fee,
    }


def _closed_summary(position: dict, *, exit_date: str) -> dict:
    return {
        "position_id": position["id"],
        "entry_date": position["entry_date"],
        "exit_date": exit_date,
        "average_entry": round(position["average_entry"], 5),
        "shares_bought": position["shares_bought"],
        "shares_sold": position["shares_sold"],
        "realized_pnl_usd": round(position["realized_pnl"], 2),
        "fees_usd": round(position["fees_paid"], 2),
        "return_pct_on_gross_buys": round(position["realized_pnl"] / position["gross_buy_notional"] * 100, 3) if position["gross_buy_notional"] else 0.0,
        "exit_reasons": position["exit_reasons"],
    }


def replay(
    bars: list[dict],
    *,
    starting_equity: float = 100_000.0,
    use_factor_tilt: bool = True,
    fixed_max_deployment: bool = False,
    post_win_caution: bool = candidate.POST_WIN_CAUTION_ENABLED,
    caution_minimum_fraction: float = candidate.POST_WIN_MIN_SIZE_FRACTION,
    caution_drop_to_full_size: float = candidate.POST_WIN_DROP_TO_FULL_SIZE,
    caution_sessions_to_full_size: int = candidate.POST_WIN_SESSIONS_TO_FULL_SIZE,
) -> dict:
    """Replay confidence-sized cycles causally using completed bars and next-open limits."""
    if starting_equity <= 0 or not math.isfinite(starting_equity):
        raise ValueError("starting_equity must be positive and finite")
    sessions = _regular_sessions(bars)
    if not sessions:
        return {"sessions": 0, "trades": [], "orders": [], "ending_equity_usd": starting_equity}

    closes = [row["close"] for row in sessions]
    volumes = [row["volume"] for row in sessions]
    highs = [row["high"] for row in sessions]
    scores: list[float | None] = [None] * len(sessions)
    for index in range(1, len(sessions)):
        score = factors.score(closes[:index], volumes[:index])
        scores[index] = score["composite"]

    cash = float(starting_equity)
    position: dict | None = None
    wins_in_a_row = 0
    caution_state: dict | None = None
    caution_episodes = 0
    caution_buy_fills = 0
    caution_multipliers: list[float] = []
    orders: list[dict] = []
    closed_positions: list[dict] = []
    position_counter = 0
    last_flatten_day_index = -1
    equity_curve: list[tuple[str, float]] = []
    peak_equity = starting_equity
    max_drawdown = 0.0
    factor_scores_used: list[float] = []
    fees_paid_total = 0.0

    for day_index, day in enumerate(sessions):
        if day_index < candidate.REFERENCE_SESSIONS:
            anchor_for_day = None
        else:
            anchor_for_day = candidate.reference_high(highs[day_index - candidate.REFERENCE_SESSIONS:day_index])

        session_high = -math.inf
        session_low = math.inf
        for bar_index, bar in enumerate(day["bars"]):
            op, hi, lo, close = (float(bar[key]) for key in ("o", "h", "l", "c"))
            local = bar["_local"]
            session_high = max(session_high, hi)
            session_low = min(session_low, lo)
            if caution_state and (
                day_index > caution_state["trigger_day_index"]
                or local > caution_state["trigger_time"]
            ):
                caution_state["peak"] = max(caution_state["peak"], hi)

            if position and position["qty"] > 0:
                targets = candidate.target_prices(position["average_entry"])
                opening_spike = local.time() < time(10, 30)
                spike_touch = opening_spike and hi >= targets["full_exit"] * (1 + SLIP)
                if spike_touch:
                    fill = max(targets["full_exit"], op) if op >= targets["full_exit"] else targets["full_exit"]
                    qty = position["qty"]
                    fee = _sell_fees(fill, qty)
                    order = _sell(position, qty, fill, "opening_spike_5pct", fee, day_index=day_index)
                    cash += fill * qty - fee
                    fees_paid_total += fee
                    orders.append({"date": day["date"], "time": bar["t"], **order})
                elif not position["partial_trim_sold"] and hi >= targets["sideways_trim"] * (1 + SLIP):
                    qty = max(1, math.floor(position["qty"] * candidate.SIDEWAYS_SELL_FRACTION))
                    fill = max(targets["sideways_trim"], op) if op >= targets["sideways_trim"] else targets["sideways_trim"]
                    fee = _sell_fees(fill, qty)
                    order = _sell(position, qty, fill, "sideways_trim_1pct", fee, day_index=day_index)
                    cash += fill * qty - fee
                    fees_paid_total += fee
                    orders.append({"date": day["date"], "time": bar["t"], **order})

                if position["qty"] == 0:
                    summary = _closed_summary(position, exit_date=day["date"])
                    closed_positions.append(summary)
                    if summary["realized_pnl_usd"] > 0:
                        wins_in_a_row += 1
                    else:
                        wins_in_a_row = 0
                    if post_win_caution and wins_in_a_row >= 2:
                        caution_state = {
                            "trigger_day_index": day_index,
                            "trigger_time": local,
                            "peak": fill,
                        }
                        caution_episodes += 1
                        wins_in_a_row = 0
                    position = None
                    last_flatten_day_index = day_index

            if bar_index >= len(day["bars"]) - 1:
                continue
            if day_index < candidate.REFERENCE_SESSIONS or session_high <= session_low:
                continue

            anchor = position["anchor"] if position else anchor_for_day
            if anchor is None:
                continue
            signal = candidate.entry_signal(
                price=close,
                anchor=anchor,
                session_low=session_low,
                session_high=session_high,
            )
            if signal is None:
                continue

            if position:
                # Keep the stored replay comparable to its original candidate;
                # production Smart now permits a qualifying same-session add.
                sessions_since_trade = day_index - position["last_trade_day_index"]
                if not candidate.add_is_eligible(
                    current_price=close,
                    last_buy_price=position["last_buy_price"],
                    minimum_drop_pct=candidate.DEFAULT_STRATEGY_SETTINGS["min_add_drop_from_last_buy_pct"],
                ) or sessions_since_trade <= 1:
                    continue
                cycle_start_cash = position["cycle_start_free_cash"]
                factor_score = position["factor_score"]
                current_basis = position["cost_basis"]
            else:
                if day_index <= last_flatten_day_index:
                    continue
                cycle_start_cash = cash
                factor_score = scores[day_index] if use_factor_tilt else None
                current_basis = 0.0

            if fixed_max_deployment:
                deployment_fraction = candidate.MAX_CYCLE_DEPLOYMENT
            else:
                deployment_fraction = candidate.target_deployment_fraction(
                    signal.drawdown,
                    factor_score if use_factor_tilt else None,
                )
            caution_multiplier = 1.0
            if post_win_caution and caution_state:
                drawdown_from_peak = max(0.0, 1.0 - close / caution_state["peak"])
                caution_multiplier = candidate.post_win_size_multiplier(
                    minimum_fraction=caution_minimum_fraction,
                    drawdown_from_peak=drawdown_from_peak,
                    drop_to_full_size=caution_drop_to_full_size,
                    sessions_since_trigger=day_index - caution_state["trigger_day_index"],
                    sessions_to_full_size=caution_sessions_to_full_size,
                )
                if caution_multiplier >= 1.0:
                    caution_state = None
            cycle_budget = cycle_start_cash * candidate.MAX_CYCLE_DEPLOYMENT
            effective_deployment_fraction = deployment_fraction * caution_multiplier
            target_basis = min(cycle_start_cash * effective_deployment_fraction, cycle_budget)
            next_open = float(day["bars"][bar_index + 1]["o"])
            limit_price = close * (1 + SLIP)
            if next_open * (1 + SLIP) > limit_price:
                continue
            fill = min(next_open * (1 + SLIP), limit_price)
            desired_add = max(0.0, target_basis - current_basis)
            remaining_budget = max(0.0, cycle_budget - current_basis)
            order_notional = min(desired_add, remaining_budget, cash, candidate.MAX_ORDER_NOTIONAL_USD)
            qty = math.floor(order_notional / fill)
            buy_fee = _buy_fees(fill, qty) if qty > 0 else 0.0
            while qty > 0 and (qty * fill + buy_fee > order_notional or qty * fill + buy_fee > cash):
                qty -= 1
                buy_fee = _buy_fees(fill, qty) if qty > 0 else 0.0
            if qty <= 0:
                continue

            if position is None:
                position_counter += 1
                position = {
                    "id": f"C{position_counter:03d}",
                    "entry_date": day["date"],
                    "anchor": anchor,
                    "cycle_start_free_cash": cycle_start_cash,
                    "factor_score": factor_score,
                    "fees_paid": 0.0,
                    "qty": 0,
                    "average_entry": 0.0,
                    "cost_basis": 0.0,
                    "shares_bought": 0,
                    "shares_sold": 0,
                    "gross_buy_notional": 0.0,
                    "realized_pnl": 0.0,
                    "last_buy_price": fill,
                    "last_trade_day_index": day_index,
                    "partial_trim_sold": False,
                    "exit_reasons": [],
                }
                if factor_score is not None:
                    factor_scores_used.append(float(factor_score))

            cash -= qty * fill + buy_fee
            fees_paid_total += buy_fee
            _buy(position, qty, fill, buy_fee, day_index=day_index)
            if post_win_caution and caution_multiplier < 1.0:
                caution_buy_fills += 1
                caution_multipliers.append(caution_multiplier)
            orders.append({
                "date": day["date"],
                "time": day["bars"][bar_index + 1]["t"],
                "side": "buy",
                "position_id": position["id"],
                "qty": qty,
                "fill": fill,
                "notional_usd": round(qty * fill, 2),
                "fees_usd": buy_fee,
                "total_cost_usd": round(qty * fill + buy_fee, 2),
                "signal_close": close,
                "limit_price": limit_price,
                "reference_high": anchor,
                "drawdown_pct": round(signal.drawdown * 100, 3),
                "confidence_pct": round(signal.confidence * 100, 1),
                "base_target_deployment_pct": round(deployment_fraction * 100, 2),
                "post_win_size_multiplier": round(caution_multiplier, 4),
                "target_deployment_pct": round(effective_deployment_fraction * 100, 2),
                "factor_score": factor_score,
            })

        mark = day["close"]
        daily_equity = _equity(cash, position, mark)
        equity_curve.append((day["date"], daily_equity))
        peak_equity = max(peak_equity, daily_equity)
        max_drawdown = max(max_drawdown, (peak_equity - daily_equity) / peak_equity)

    final_mark = sessions[-1]["close"]
    ending_equity = _equity(cash, position, final_mark)
    exits = [order for order in orders if order["side"] == "sell"]
    exit_reasons: dict[str, int] = defaultdict(int)
    for order in exits:
        exit_reasons[order["reason"]] += 1

    open_positions = []
    open_pnl = 0.0
    realized_pnl = sum(row["realized_pnl_usd"] for row in closed_positions)
    if position:
        liquidation_price = final_mark * (1 - SLIP)
        liquidation_proceeds = position["qty"] * liquidation_price - _sell_fees(liquidation_price, position["qty"])
        open_pnl = liquidation_proceeds - position["cost_basis"]
        realized_pnl += position["realized_pnl"]
        open_positions.append({
            "position_id": position["id"],
            "entry_date": position["entry_date"],
            "anchor": position["anchor"],
            "average_entry": round(position["average_entry"], 5),
            "shares_bought": position["shares_bought"],
            "shares_sold": position["shares_sold"],
            "remaining_shares": position["qty"],
            "cost_basis_usd": round(position["cost_basis"], 2),
            "realized_pnl_usd": round(position["realized_pnl"], 2),
            "unrealized_pnl_usd": round(open_pnl, 2),
            "estimated_liquidation_price": round(liquidation_price, 5),
            "estimated_liquidation_fees_usd": round(_sell_fees(liquidation_price, position["qty"]), 2),
            "fees_paid_usd": round(position["fees_paid"], 2),
            "exit_reasons_so_far": position["exit_reasons"],
            "factor_score": position["factor_score"],
        })

    return {
        "strategy_id": candidate.STRATEGY_ID,
        "factor_tilt_enabled": use_factor_tilt,
        "fixed_max_deployment": fixed_max_deployment,
        "post_win_caution_enabled": post_win_caution,
        "post_win_caution_parameters": {
            "minimum_size_fraction": caution_minimum_fraction,
            "drop_to_full_size": caution_drop_to_full_size,
            "sessions_to_full_size": caution_sessions_to_full_size,
        } if post_win_caution else None,
        "sessions": len(sessions),
        "first_session": sessions[0]["date"],
        "last_session": sessions[-1]["date"],
        "starting_equity_usd": starting_equity,
        "ending_equity_usd": round(ending_equity, 2),
        "net_return_pct": round((ending_equity / starting_equity - 1) * 100, 3),
        "max_mark_to_market_drawdown_pct": round(max_drawdown * 100, 3),
        "entry_fills": sum(1 for order in orders if order["side"] == "buy"),
        "exit_fills": len(exits),
        "closed_positions": len(closed_positions),
        "closed_position_win_rate_pct": round(100 * sum(row["realized_pnl_usd"] > 0 for row in closed_positions) / len(closed_positions), 1) if closed_positions else None,
        "realized_pnl_usd": round(realized_pnl, 2),
        "fees_paid_usd": round(fees_paid_total, 2),
        "profitable_full_closes": sum(row["realized_pnl_usd"] > 0 for row in closed_positions),
        "unprofitable_full_closes": sum(row["realized_pnl_usd"] <= 0 for row in closed_positions),
        "post_win_caution_episodes": caution_episodes,
        "reduced_size_buy_fills": caution_buy_fills,
        "mean_reduced_size_multiplier": round(statistics.mean(caution_multipliers), 4) if caution_multipliers else None,
        "consecutive_profitable_full_closes_at_end": wins_in_a_row,
        "post_win_caution_active_at_end": caution_state is not None,
        "closed_position_details": closed_positions,
        "open_position_details": open_positions,
        "open_positions_at_end": len(open_positions),
        "open_shares_at_end": position["qty"] if position else 0,
        "open_mark_to_market_pnl_usd": round(open_pnl, 2),
        "exit_reasons": dict(exit_reasons),
        "factor_score_samples_used": len(factor_scores_used),
        "factor_score_median_when_cycle_started": round(statistics.median(factor_scores_used), 3) if factor_scores_used else None,
        "orders": orders,
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Replay the research-only Smart pullback candidate on SIP 5-minute bars")
    parser.add_argument("--db", default="../data/algo_market.sqlite3", help="read-only OpenStock market archive")
    parser.add_argument("--start", default="2026-06-12")
    parser.add_argument("--end", default="2026-12-01")
    parser.add_argument("--equity", type=float, default=100_000.0)
    parser.add_argument("--output", help="optional JSON results path")
    args = parser.parse_args(argv)

    bars = load_sip_5m(args.db, start=args.start, end=args.end)
    no_caution = replay(bars, starting_equity=args.equity, use_factor_tilt=True)
    dynamic_default = replay(bars, starting_equity=args.equity, use_factor_tilt=True, post_win_caution=True)
    dynamic_fast = replay(
        bars,
        starting_equity=args.equity,
        use_factor_tilt=True,
        post_win_caution=True,
        caution_minimum_fraction=0.50,
        caution_drop_to_full_size=0.05,
        caution_sessions_to_full_size=3,
    )
    dynamic_slow = replay(
        bars,
        starting_equity=args.equity,
        use_factor_tilt=True,
        post_win_caution=True,
        caution_minimum_fraction=0.50,
        caution_drop_to_full_size=0.25,
        caution_sessions_to_full_size=5,
    )
    always_max = replay(bars, starting_equity=args.equity, use_factor_tilt=False, fixed_max_deployment=True)
    output = {
        "simulation": "position_level_historical_limit_order_replay_no_broker_calls",
        "data_source": "OpenStock market_bar: feed=sip, adjustment=split, timeframe=5Min, symbol=SPCX",
        "selected_candidate": "confidence_sized_no_caution",
        "post_win_size_throttle_enabled_in_candidate": candidate.POST_WIN_CAUTION_ENABLED,
        "execution_assumptions": {
            "entry": "next 5-minute open plus up to 25 bp; skip if above signal limit",
            "sell_targets": "25 bp candle-high cushion; sell at resting limit, with 5% opening-hour exit taking priority",
            "cycle_budget": "target 30% to 90% of cycle-start free cash; current cost basis is capped at 90%",
            "rebuys": "wait one full session and require another 2% decline from last buy fill",
            "ambiguous_bar": "opening-hour 5% full exit takes priority over the 1% partial trim",
            "cycle_success": "only a completed position close with positive realized P&L counts toward the two-win streak; a 20% trim does not",
            "post_win_caution": "after two consecutive profitable full closes, each valid H20 buy/add is sized by the dynamic drop-or-time multiplier; no buy signal is vetoed",
            "missed_targets": "position remains open; no forced loss exit",
            "end_mark": "assume immediate liquidation at final close less 25 bp and estimated sell-side fees",
            "broker_fees": "zero commission plus estimated SEC, FINRA TAF, and CAT pass-through fees; partner-specific fees may differ",
            "broker_fee_rates": {
                "commission_usd": 0,
                "sec_sell_rate": SEC_SELL_FEE_RATE,
                "finra_taf_per_sell_share_usd": FINRA_TAF_PER_SHARE,
                "finra_taf_max_per_sell_usd": FINRA_TAF_MAX_PER_ORDER,
                "cat_per_executed_share_usd": CAT_PER_SHARE,
                "fee_schedule_reference": "Alpaca Brokerage Fee Schedule revised 2026-06-01",
            },
            "spread_proxy": "25 bp adverse execution allowance; historical bid/ask quotes and queue position are unavailable",
        },
        "confidence_sized_no_caution": no_caution,
        "confidence_sized_dynamic_default": dynamic_default,
        "confidence_sized_dynamic_fast_5pct_3sessions": dynamic_fast,
        "confidence_sized_dynamic_slow_25pct_5sessions": dynamic_slow,
        "same_rules_always_max_90pct": always_max,
        "limitations": [
            "The replay uses Alpaca SIP OHLC bars to represent OpenStock execution, not Trade Republic fills.",
            "OHLC bars cannot confirm the order queue, exact spread, or intrabar order of a target touch and price reversal.",
            "The dynamic trigger is based on two realized profitable full closes, which operationally means the candidate's opening-hour 5% exit; the earlier +2% chart event is not used as a filled exit.",
            "This six-month historical replay is not out-of-sample evidence and does not establish a persistent positive regime.",
        ],
    }
    rendered = json.dumps(output, indent=2, sort_keys=True)
    if args.output:
        path = Path(args.output)
        path.write_text(rendered + "\n", encoding="utf-8")
        path.chmod(0o600)
    print(rendered)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
