"""Research-only event study for dynamic sizing after two overnight wins.

Reads saved Trade Republic OHLC candles only. It does not connect to a broker
or change the active Smart runner.
"""

from __future__ import annotations

import argparse
from collections import defaultdict
from datetime import datetime, time, timedelta
import html
import json
import math
from pathlib import Path
import statistics
from zoneinfo import ZoneInfo

from smart import pullback_candidate as candidate


BERLIN = ZoneInfo("Europe/Berlin")
NEW_YORK = ZoneInfo("America/New_York")
ENTRY_BERLIN_END = time(21, 0)
OPEN_START = time(9, 30)
OPEN_END = time(9, 50)
DEFAULT_PROFIT_TARGET = 0.02
DEFAULT_CAUTION_WINDOW = 5


def load_tib_bars(path: str | Path, *, minutes: int = 10) -> list[dict]:
    """Load saved TIB candles and attach timezone-aware interval boundaries."""
    if minutes <= 0:
        raise ValueError("minutes must be positive")
    payload = json.loads(Path(path).read_text(encoding="utf-8"))
    rows = payload.get("candles")
    if not isinstance(rows, list):
        raise ValueError("input must contain a candles list")
    bars = []
    for row in rows:
        start = datetime.fromisoformat(str(row["time"]).replace("Z", "+00:00"))
        if start.tzinfo is None:
            raise ValueError("TIB candle timestamp must include a timezone")
        end = start + timedelta(minutes=minutes)
        bars.append({
            "start": start,
            "end": end,
            "berlin_start": start.astimezone(BERLIN),
            "berlin_end": end.astimezone(BERLIN),
            "ny_start": start.astimezone(NEW_YORK),
            "ny_end": end.astimezone(NEW_YORK),
            "open": float(row["open"]),
            "high": float(row["high"]),
            "low": float(row["low"]),
            "close": float(row["close"]),
        })
    bars.sort(key=lambda row: row["start"])
    return bars


def group_sessions(bars: list[dict]) -> tuple[list[dict], dict[str, list[dict]]]:
    """Return regular U.S. sessions and Berlin-calendar evening candles."""
    ny_days: dict[str, list[dict]] = defaultdict(list)
    berlin_days: dict[str, list[dict]] = defaultdict(list)
    for bar in bars:
        ny_days[bar["ny_start"].date().isoformat()].append(bar)
        berlin_days[bar["berlin_end"].date().isoformat()].append(bar)
    sessions = []
    for day, rows in sorted(ny_days.items()):
        rth = [row for row in rows if OPEN_START <= row["ny_start"].time() < time(16, 0)]
        if rth:
            sessions.append({"date": day, "bars": sorted(rth, key=lambda row: row["start"])})
    return sessions, berlin_days


def build_evening_cycles(
    sessions: list[dict],
    berlin_days: dict[str, list[dict]],
    *,
    profit_target: float = DEFAULT_PROFIT_TARGET,
) -> list[dict]:
    """Measure evening reference entries and next-session target touches.

    A touch requires a 25 bp candle-high cushion. These are pattern labels, not
    broker-confirmed trades.
    """
    if not 0 < profit_target < 1:
        raise ValueError("profit_target must be between 0 and 1")
    session_index = {session["date"]: index for index, session in enumerate(sessions)}
    cycles = []
    for berlin_day, rows in sorted(berlin_days.items()):
        evening = next((bar for bar in rows if bar["berlin_end"].time() == ENTRY_BERLIN_END), None)
        if evening is None:
            continue
        entry_date = evening["ny_end"].date().isoformat()
        index = session_index.get(entry_date)
        if index is None or index + 1 >= len(sessions):
            continue
        next_session = sessions[index + 1]
        opening = [bar for bar in next_session["bars"] if OPEN_START <= bar["ny_start"].time() < OPEN_END]
        if not opening:
            continue
        target = evening["close"] * (1 + profit_target)
        cushioned_target = target * (1 + candidate.EXECUTION_SLIPPAGE_BPS / 10_000)
        max_high = max(bar["high"] for bar in opening)
        sell_bar = next((bar for bar in opening if bar["ny_end"].time() == OPEN_END), opening[-1])
        cycles.append({
            "entry_date_berlin": berlin_day,
            "entry_session_date": entry_date,
            "entry_session_index": index,
            "entry_time": evening["ny_end"],
            "entry_price": evening["close"],
            "target_price": target,
            "opening_high": max_high,
            "success": max_high >= cushioned_target,
            "sell_session_date": next_session["date"],
            "sell_session_index": index + 1,
            "sell_time": sell_bar["ny_end"],
        })
    return sorted(cycles, key=lambda row: row["entry_session_index"])


def _signal_on_session(session: dict, prior_sessions: list[dict], index: int) -> dict | None:
    """Find the first completed bar satisfying the existing causal H20 signal."""
    prior_highs = [max(bar["high"] for bar in row["bars"]) for row in prior_sessions[-candidate.REFERENCE_SESSIONS:]]
    anchor = candidate.reference_high(prior_highs)
    if anchor is None:
        return None
    running_low, running_high = math.inf, 0.0
    for bar in session["bars"]:
        running_low = min(running_low, bar["low"])
        running_high = max(running_high, bar["high"])
        signal = candidate.entry_signal(
            price=bar["close"],
            anchor=anchor,
            session_low=running_low,
            session_high=running_high,
        )
        if signal is not None:
            return {
                "session_date": session["date"],
                "session_index": index,
                "time": bar["ny_end"],
                "price": bar["close"],
                "anchor_h20": anchor,
                "h20_drawdown": signal.drawdown,
                "confidence": signal.confidence,
                "session_location": signal.session_location,
            }
    return None


def build_two_win_windows(
    cycles: list[dict],
    sessions: list[dict],
    *,
    caution_window: int = DEFAULT_CAUTION_WINDOW,
) -> list[dict]:
    """Join consecutive successful cycles and inspect later H20 buy signals."""
    if caution_window < 1:
        raise ValueError("caution_window must be positive")
    windows = []
    for first, second in zip(cycles, cycles[1:]):
        if not (first["success"] and second["success"]):
            continue
        if second["entry_session_index"] != first["sell_session_index"]:
            continue
        trigger_index = second["sell_session_index"]
        # The H20 signal needs 20 completed sessions before the first
        # post-streak entry window; do not count archive warm-up events.
        if trigger_index + 1 < candidate.REFERENCE_SESSIONS:
            continue
        available = min(caution_window, len(sessions) - trigger_index - 1)
        if available < 1:
            continue
        trigger_session = sessions[trigger_index]
        skipped_evening = next(
            (bar for bar in trigger_session["bars"] if bar["berlin_end"].time() == ENTRY_BERLIN_END),
            None,
        )
        if skipped_evening is None:
            continue
        trigger_time = second["sell_time"]
        trigger_peak = max(
            second["target_price"],
            max(
                (bar["high"] for bar in trigger_session["bars"] if bar["ny_start"] >= trigger_time),
                default=second["target_price"],
            ),
        )
        first_signal = None
        for offset in range(1, available + 1):
            index = trigger_index + offset
            first_signal = _signal_on_session(sessions[index], sessions[:index], index)
            if first_signal is not None:
                break

        if first_signal is None:
            drawdown = elapsed = post_win_peak = base_fraction = None
        else:
            index = first_signal["session_index"]
            timed_bars = [
                bar for session in sessions[trigger_index:index + 1]
                for bar in session["bars"]
                if bar["ny_start"] >= trigger_time and bar["ny_end"] <= first_signal["time"]
            ]
            post_win_peak = max(trigger_peak, max((bar["high"] for bar in timed_bars), default=trigger_peak))
            drawdown = max(0.0, 1 - first_signal["price"] / post_win_peak)
            elapsed = index - trigger_index
            base_fraction = candidate.target_deployment_fraction(first_signal["h20_drawdown"], None)

        windows.append({
            "first_win_entry": first["entry_date_berlin"],
            "second_win_entry": second["entry_date_berlin"],
            "trigger_sell_date": second["sell_session_date"],
            "trigger_sell_time": trigger_time,
            "trigger_peak": trigger_peak,
            "skipped_evening_price": skipped_evening["close"],
            "first_caution_session": sessions[trigger_index + 1]["date"],
            "available_caution_sessions": available,
            "first_h20_signal": first_signal,
            "sessions_to_signal": elapsed,
            "drawdown_from_post_win_peak": drawdown,
            "post_win_peak_at_signal": post_win_peak,
            "base_deployment_fraction": base_fraction,
            "chart_sessions": sessions[trigger_index + 1:trigger_index + 1 + available],
        })
    return windows


def parameter_sweep(windows: list[dict]) -> list[dict]:
    """Summarize sizing across 5-25% drawdowns, 3-5 sessions, and three floors."""
    results = []
    for minimum in (0.25, 0.50, 0.75):
        for drop in (0.05, 0.10, 0.15, 0.20, 0.25):
            for sessions in (3, 4, 5):
                multipliers, notionals = [], []
                for window in windows:
                    if window["first_h20_signal"] is None:
                        continue
                    multiplier = candidate.post_win_size_multiplier(
                        minimum_fraction=minimum,
                        drawdown_from_peak=window["drawdown_from_post_win_peak"],
                        drop_to_full_size=drop,
                        sessions_since_trigger=window["sessions_to_signal"],
                        sessions_to_full_size=sessions,
                    )
                    multipliers.append(multiplier)
                    notionals.append(100_000 * window["base_deployment_fraction"] * multiplier)
                results.append({
                    "minimum_size_fraction": minimum,
                    "drawdown_to_full_size": drop,
                    "sessions_to_full_size": sessions,
                    "windows_with_signal": len(multipliers),
                    "windows_without_signal": len(windows) - len(multipliers),
                    "mean_multiplier": round(statistics.mean(multipliers), 4) if multipliers else None,
                    "median_multiplier": round(statistics.median(multipliers), 4) if multipliers else None,
                    "mean_notional_per_100k_free_cash_usd": round(statistics.mean(notionals), 2) if notionals else None,
                    "median_notional_per_100k_free_cash_usd": round(statistics.median(notionals), 2) if notionals else None,
                    "full_size_entry_count": sum(value >= 1 for value in multipliers),
                })
    return results


def _make_svg_chart(windows: list[dict], *, title: str, output: Path) -> None:
    """Write daily ranges and closing prices after the two-win pause as SVG."""
    width, height = 1080, 660
    left, right, top, bottom = 90, 330, 72, 90
    plot_w, plot_h = width - left - right, height - top - bottom
    observations = []
    for win, window in enumerate(windows):
        base = window["skipped_evening_price"]
        for offset, session in enumerate(window["chart_sessions"], start=1):
            bars = session["bars"]
            if not bars:
                continue
            observations.append({
                "window": win,
                "offset": offset,
                "low": (min(bar["low"] for bar in bars) / base - 1) * 100,
                "high": (max(bar["high"] for bar in bars) / base - 1) * 100,
                "close": (bars[-1]["close"] / base - 1) * 100,
            })
    if not observations:
        return
    ymin = min(-12.0, math.floor(min(row["low"] for row in observations) / 2) * 2)
    ymax = max(4.0, math.ceil(max(row["high"] for row in observations) / 2) * 2)
    y = lambda value: top + (ymax - value) / (ymax - ymin) * plot_h
    x = lambda offset: left + (offset - 0.5) / DEFAULT_CAUTION_WINDOW * plot_w
    colors = ["#2463eb", "#dc2626", "#059669", "#9333ea", "#d97706", "#0891b2", "#be185d", "#4d7c0f", "#475569", "#ea580c"]
    svg = [
        f'<svg xmlns="http://www.w3.org/2000/svg" width="{width}" height="{height}" viewBox="0 0 {width} {height}">',
        '<rect width="100%" height="100%" fill="#ffffff"/>',
        f'<text x="{left}" y="34" font-family="sans-serif" font-size="19" font-weight="bold">{html.escape(title)}</text>',
        f'<text x="{left}" y="54" font-family="sans-serif" font-size="12" fill="#475569">Session ranges and closes, normalized to the evening quote skipped after two +2% opening target touches</text>',
    ]
    for tick in range(int(math.ceil(ymin / 5) * 5), int(ymax) + 1, 5):
        yy = y(tick)
        color = "#64748b" if tick == 0 else "#e2e8f0"
        svg.extend([
            f'<line x1="{left}" y1="{yy:.1f}" x2="{left + plot_w}" y2="{yy:.1f}" stroke="{color}"/>',
            f'<text x="{left - 12}" y="{yy + 4:.1f}" text-anchor="end" font-family="sans-serif" font-size="11" fill="#334155">{tick}%</text>',
        ])
    for offset in range(1, DEFAULT_CAUTION_WINDOW + 1):
        xx = x(offset)
        svg.extend([
            f'<line x1="{xx:.1f}" y1="{top}" x2="{xx:.1f}" y2="{top + plot_h}" stroke="#f1f5f9"/>',
            f'<text x="{xx:.1f}" y="{top + plot_h + 22}" text-anchor="middle" font-family="sans-serif" font-size="11" fill="#334155">Session +{offset}</text>',
        ])
    svg.append(f'<text x="22" y="{top + plot_h / 2:.1f}" transform="rotate(-90 22 {top + plot_h / 2:.1f})" font-family="sans-serif" font-size="12" fill="#334155">Return vs. skipped evening quote</text>')
    for win, window in enumerate(windows):
        color = colors[win % len(colors)]
        rows = [row for row in observations if row["window"] == win]
        pts = []
        for row in rows:
            xx = x(row["offset"])
            svg.append(f'<line x1="{xx:.1f}" y1="{y(row["high"]):.1f}" x2="{xx:.1f}" y2="{y(row["low"]):.1f}" stroke="{color}" stroke-opacity="0.28" stroke-width="6"/>')
            pts.append(f'{xx:.1f},{y(row["close"]):.1f}')
        if len(pts) > 1:
            svg.append(f'<polyline points="{" ".join(pts)}" fill="none" stroke="{color}" stroke-opacity="0.72" stroke-width="2"/>')
        for row in rows:
            svg.append(f'<circle cx="{x(row["offset"]):.1f}" cy="{y(row["close"]):.1f}" r="3.2" fill="{color}"/>')
        signal = window["first_h20_signal"]
        if signal is not None:
            signal_offset = window["sessions_to_signal"]
            value = (signal["price"] / window["skipped_evening_price"] - 1) * 100
            if 1 <= signal_offset <= DEFAULT_CAUTION_WINDOW:
                svg.append(f'<path d="M {x(signal_offset):.1f} {y(value):.1f} l 6 -10 l 6 10 z" fill="{color}" stroke="#0f172a" stroke-width="0.5"/>')
    svg.append(f'<text x="{left}" y="{height - 26}" font-family="sans-serif" font-size="11" fill="#475569">Vertical bars: session low–high; dots and lines: session close; triangles: first existing H20 signal.</text>')
    legend_x, legend_y = left + plot_w + 28, top + 8
    svg.append(f'<text x="{legend_x}" y="{legend_y}" font-family="sans-serif" font-size="12" font-weight="bold" fill="#0f172a">Two-win windows</text>')
    for index, window in enumerate(windows):
        yy = legend_y + 22 + index * 20
        color = colors[index % len(colors)]
        label = f'{window["first_win_entry"]} / {window["second_win_entry"]}'
        svg.append(f'<line x1="{legend_x}" y1="{yy - 4}" x2="{legend_x + 18}" y2="{yy - 4}" stroke="{color}" stroke-width="3"/>')
        svg.append(f'<text x="{legend_x + 24}" y="{yy}" font-family="sans-serif" font-size="10" fill="#334155">{html.escape(label)}</text>')
    svg.append("</svg>")
    output.write_text("\n".join(svg) + "\n", encoding="utf-8")
    output.chmod(0o600)


def analyze(bars: list[dict], *, profit_target: float = DEFAULT_PROFIT_TARGET) -> tuple[dict, list[dict]]:
    sessions, berlin_days = group_sessions(bars)
    cycles = build_evening_cycles(sessions, berlin_days, profit_target=profit_target)
    windows = build_two_win_windows(cycles, sessions)
    sweep = parameter_sweep(windows)
    default_configuration = {
        "minimum_size_fraction": candidate.POST_WIN_MIN_SIZE_FRACTION,
        "drawdown_to_full_size": candidate.POST_WIN_DROP_TO_FULL_SIZE,
        "sessions_to_full_size": candidate.POST_WIN_SESSIONS_TO_FULL_SIZE,
    }
    default_result = next(
        row for row in sweep
        if row["minimum_size_fraction"] == default_configuration["minimum_size_fraction"]
        and row["drawdown_to_full_size"] == default_configuration["drawdown_to_full_size"]
        and row["sessions_to_full_size"] == default_configuration["sessions_to_full_size"]
    )
    result = {
        "study": "post_two_winning_evening_to_open_cycles_dynamic_size_event_study",
        "period": {
            "first_bar": bars[0]["start"].isoformat() if bars else None,
            "last_bar": bars[-1]["end"].isoformat() if bars else None,
        },
        "candle_minutes": round(statistics.median(
            (bars[index + 1]["start"] - bars[index]["start"]).total_seconds() / 60
            for index in range(min(len(bars) - 1, 500))
        )) if len(bars) > 1 else None,
        "method": {
            "cycle_entry": "close of the TIB candle ending 21:00 Europe/Berlin",
            "successful_cycle_proxy": f"+{profit_target * 100:.1f}% target touched in the first 20 minutes of next U.S. session, with 25 bp high cushion",
            "caution_trigger": "after two consecutive successful evening-to-open target touches; first following U.S. session is caution session +1",
            "reentry_signal": "first completed bar satisfying existing causal H20 signal: 6.716%-20.456% below the prior 20 completed session highs and in the lower half of the running session range",
            "dynamic_size": "minimum + (1-minimum) * max(clamp(drawdown_from_post-win-high / drop_threshold), clamp(elapsed_sessions / time_threshold))",
            "drop_threshold": "drawdown from the second target sale price or any later TIB candle high, through the H20 signal bar",
            "sizing_base": "existing H20 confidence-based target deployment; dynamic factor multiplies it, so the caution rule does not block a valid buy signal",
        },
        "counts": {
            "regular_sessions": len(sessions),
            "evening_to_open_pairs": len(cycles),
            "successful_pairs": sum(row["success"] for row in cycles),
            "two_success_windows": len(windows),
            "windows_with_h20_signal_within_five_sessions": sum(row["first_h20_signal"] is not None for row in windows),
            "windows_without_h20_signal_within_five_sessions": sum(row["first_h20_signal"] is None for row in windows),
            "overlapping_windows": True,
        },
        "two_win_windows": [{key: value for key, value in win.items() if key != "chart_sessions"} for win in windows],
        "proposed_default": {**default_configuration, "observed_sizing_summary": default_result},
        "sweep": sweep,
        "limitations": [
            "TIB OHLC candles cannot confirm executable bid/ask fills, spread, or queue position.",
            "A candle-high target touch is only a proxy; the study does not claim a completed buy or sell.",
            "The windows overlap and are event observations, not independent portfolio trades.",
            "The five-session search is descriptive; it does not force a loss exit or compute portfolio P&L.",
            "The historical sample covers a short, unusual post-IPO period and cannot validate the long-term rising-regime assumption.",
        ],
    }
    return result, windows


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Analyze flexible post-win sizing on saved SPCX TIB history")
    parser.add_argument("--tib-json", required=True, help="path to saved Trade Republic TIB candles")
    parser.add_argument("--minutes", type=int, default=10, help="candle width in minutes")
    parser.add_argument("--profit-target", type=float, default=DEFAULT_PROFIT_TARGET)
    parser.add_argument("--output", help="optional JSON result path")
    parser.add_argument("--chart-output", help="optional SVG chart path")
    args = parser.parse_args(argv)
    bars = load_tib_bars(args.tib_json, minutes=args.minutes)
    result, windows = analyze(bars, profit_target=args.profit_target)
    result["input"] = str(Path(args.tib_json).resolve())
    if args.chart_output:
        _make_svg_chart(
            windows,
            title=f"SPCX: pullbacks after two +{args.profit_target * 100:.0f}% opening target touches",
            output=Path(args.chart_output),
        )
        result["chart_svg"] = str(Path(args.chart_output).resolve())
    rendered = json.dumps(result, indent=2, sort_keys=True, default=lambda value: value.isoformat() if isinstance(value, datetime) else value)
    if args.output:
        output_path = Path(args.output)
        output_path.write_text(rendered + "\n", encoding="utf-8")
        output_path.chmod(0o600)
    print(rendered)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
