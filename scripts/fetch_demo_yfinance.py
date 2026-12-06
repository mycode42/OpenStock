#!/usr/bin/env python3
"""Fetch one bounded demo snapshot; any Yahoo error aborts the whole snapshot."""
import argparse
import datetime as dt
import json
import math
import sys
import time
import warnings

warnings.filterwarnings('ignore', module=r'yfinance\.utils')

warnings.filterwarnings(
    'ignore',
    message=r"The 'offset' keyword does not take effect.*",
    category=RuntimeWarning,
)

import pandas as pd
import yfinance as yf


CONFIG = {
    "5m": ("5d", "5m"),
    "15m": ("1mo", "15m"),
    "1d": ("5y", "1d"),
}


def normalize(frame):
    if frame is None or frame.empty:
        return frame
    if isinstance(frame.columns, pd.MultiIndex):
        frame.columns = frame.columns.get_level_values(0)
    return frame


def fetch(symbol, period, interval):
    frame = yf.Ticker(symbol).history(
        period=period,
        interval=interval,
        auto_adjust=False,
        actions=False,
        repair=False,
        keepna=False,
        timeout=12,
    )
    frame = normalize(frame)
    if frame is None or frame.empty or "Close" not in frame:
        raise RuntimeError(f"Yahoo returned no {interval} history for {symbol}")
    return frame


def resample(frame, rule):
    alignment = {"closed": "left", "label": "left"}
    if rule != "W-FRI":
        alignment.update({"origin": "start_day", "offset": "9h30min"})
    grouped = frame.resample(rule, **alignment).agg({
        "Open": "first", "High": "max", "Low": "min", "Close": "last", "Volume": "sum",
    })
    return grouped.dropna(subset=["Close"])


def rows(frame):
    result = []
    for stamp, row in frame.iterrows():
        close = float(row["Close"])
        if not math.isfinite(close) or close <= 0:
            continue
        timestamp = pd.Timestamp(stamp)
        if timestamp.tzinfo is None:
            timestamp = timestamp.tz_localize("America/New_York")
        timestamp = timestamp.tz_convert("UTC").isoformat().replace("+00:00", "Z")
        values = {"t": timestamp, "c": close}
        for source, target in (("Open", "o"), ("High", "h"), ("Low", "l"), ("Volume", "v")):
            value = row.get(source, 0)
            try:
                number = float(value)
            except (TypeError, ValueError):
                number = 0.0
            values[target] = number if math.isfinite(number) else 0.0
        result.append(values)
    return result


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--symbols", required=True)
    args = parser.parse_args()
    symbols = list(dict.fromkeys(item.strip().upper() for item in args.symbols.split(",") if item.strip()))
    if not symbols:
        raise RuntimeError("No demo symbols were requested")

    # Surface yfinance's HTTP/rate-limit failures so the Node caller can switch the whole demo back to simulation.
    yf.config.debug.hide_exceptions = False
    snapshot = {"source": "Yahoo Finance via yfinance", "fetched_at": dt.datetime.now(dt.timezone.utc).isoformat(), "symbols": {}}
    for symbol in symbols:
        series = {}
        frames = {}
        try:
            for key, (period, interval) in CONFIG.items():
                frames[key] = fetch(symbol, period, interval)
                series[key] = rows(frames[key])
                if not series[key]:
                    raise RuntimeError(f"Yahoo returned no usable {interval} bars for {symbol}")
                time.sleep(0.15)
            series["30m"] = rows(resample(frames["15m"], "30min"))
            series["1h"] = rows(resample(frames["15m"], "1h"))
            series["1w"] = rows(resample(frames["1d"], "W-FRI"))
            if not series["30m"] or not series["1h"] or not series["1w"]:
                raise RuntimeError(f"Yahoo returned incomplete resampled history for {symbol}")
            snapshot["symbols"][symbol] = series
        except Exception as exc:
            print(f"Yahoo/yfinance fetch failed for {symbol}: {type(exc).__name__}: {exc}", file=sys.stderr)
            return 2
    print(json.dumps(snapshot, separators=(",", ":")))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
