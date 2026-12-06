'use strict';

const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { DEMO_MARKET_SYMBOLS } = require('./demo-market-symbols');
const execFileAsync = promisify(execFile);
const SCRIPT = path.join(__dirname, '..', 'scripts', 'fetch_demo_yfinance.py');
const DEFAULT_PYTHON = path.join(__dirname, '..', '.venv-yfinance', 'bin', 'python');
const REQUIRED_SERIES = ['5m', '30m', '1h', '1d', '1w'];
const RANGE_SERIES = { '1d': '5m', '1w': '30m', '1mo': '1h', '1y': '1d', '5y': '1w' };
const DAY_MS = 86_400_000;

let snapshot = null;
let disabledReason = null;
let started = false;
let timer = null;

function validSnapshot(value, symbols = DEMO_MARKET_SYMBOLS) {
    if (!value || !value.symbols) throw new Error('Yahoo snapshot has no symbols');
    for (const symbol of symbols) {
        const item = value.symbols[symbol];
        if (!item || REQUIRED_SERIES.some(key => !Array.isArray(item[key]) || !item[key].length)) {
            throw new Error('Yahoo snapshot incomplete for ' + symbol);
        }
    }
    return value;
}

async function fetchSnapshot({ python = process.env.DEMO_YFINANCE_PYTHON || DEFAULT_PYTHON, symbols = DEMO_MARKET_SYMBOLS } = {}) {
    const { stdout } = await execFileAsync(python, [SCRIPT, '--symbols', symbols.join(',')], {
        timeout: 180_000, maxBuffer: 48 * 1024 * 1024, windowsHide: true,
    });
    return validSnapshot(JSON.parse(stdout), symbols);
}

function disable(error) {
    const detail = error?.stderr ? String(error.stderr).trim() : error?.message || error || 'Yahoo data unavailable';
    disabledReason = String(detail).slice(0, 240);
    snapshot = null;
    console.warn('Demo Yahoo market data disabled; reverting all demo market quotes/charts to simulation: ' + disabledReason);
}

async function refresh(fetcher = fetchSnapshot, symbols = DEMO_MARKET_SYMBOLS) {
    if (disabledReason) return false;
    try {
        snapshot = validSnapshot(await fetcher(), symbols);
        console.info('Demo Yahoo market data active for ' + Object.keys(snapshot.symbols).length + ' symbols.');
        return true;
    } catch (error) {
        disable(error);
        return false;
    }
}

function start({ intervalMs = 12 * 60 * 60_000, fetcher, symbols = DEMO_MARKET_SYMBOLS } = {}) {
    if (started || disabledReason) return;
    const marketSymbols = [...new Set([...DEMO_MARKET_SYMBOLS, ...symbols.map(symbol => String(symbol).trim().toUpperCase()).filter(Boolean)])];
    const load = fetcher || (() => fetchSnapshot({ symbols: marketSymbols }));
    started = true;
    refresh(() => load(), marketSymbols).then(() => {
        if (!disabledReason) {
            timer = setInterval(() => { refresh(() => load(), marketSymbols); }, intervalMs);
            timer.unref?.();
        }
    });
}

function active() { return Boolean(snapshot && !disabledReason); }
function status() { return { active: active(), disabled: Boolean(disabledReason), reason: disabledReason, observed_at: snapshot?.fetched_at || null }; }
function seriesFor(symbol, key) { return active() ? snapshot.symbols[String(symbol).toUpperCase()]?.[key] || null : null; }

function lastAtOrBefore(rows, time) {
    if (!rows?.length) return null;
    let low = 0, high = rows.length - 1, found = null;
    while (low <= high) {
        const mid = (low + high) >> 1;
        if (Date.parse(rows[mid].t) <= time) { found = rows[mid]; low = mid + 1; }
        else high = mid - 1;
    }
    return found;
}

function quote(symbol, at = Date.now()) {
    const rows = seriesFor(symbol, '5m') || seriesFor(symbol, '1d');
    const row = lastAtOrBefore(rows, at);
    return row ? { price: row.c, timestamp: row.t } : null;
}

function bars(symbol, { timeframe = '1Day', start, end, limit = 1000 } = {}) {
    const key = { '1Min': '5m', '5Min': '5m', '30Min': '30m', '1Day': '1d', '1Week': '1w' }[timeframe];
    const rows = seriesFor(symbol, key);
    if (!rows) return null;
    const from = start == null ? -Infinity : new Date(start).getTime();
    const to = end == null ? Infinity : new Date(end).getTime();
    return rows.filter(row => Date.parse(row.t) >= from && Date.parse(row.t) <= to).slice(-Math.max(1, Number(limit) || 1000));
}

function history(symbol, range, nowValue = new Date()) {
    const key = RANGE_SERIES[range];
    const rows = seriesFor(symbol, key);
    if (!rows) return null;
    const now = nowValue instanceof Date ? nowValue.getTime() : new Date(nowValue).getTime();
    if (!Number.isFinite(now)) return null;
    const duration = { '1w': 7 * DAY_MS, '1mo': 31 * DAY_MS, '1y': 366 * DAY_MS, '5y': 5 * 366 * DAY_MS }[range];
    let selected;
    if (range === '1d') {
        // On weekends/holidays show the latest completed market session, not an empty last-24-hours window.
        const latest = lastAtOrBefore(rows, now);
        if (!latest) return null;
        const latestDay = latest.t.slice(0, 10);
        selected = rows.filter(row => row.t.slice(0, 10) === latestDay && Date.parse(row.t) <= now);
    } else {
        selected = rows.filter(row => Date.parse(row.t) <= now && Date.parse(row.t) >= now - duration);
    }
    const points = selected.map(row => ({ price: row.c, recorded_at: row.t, open: row.o, high: row.h, low: row.l, close: row.c, volume: row.v }));
    if (!points.length) return null;
    return { demo_mode: true, source: 'yahoo_finance', points, start_at: points[0].recorded_at, end_at: points[points.length - 1].recorded_at, observed_at: snapshot.fetched_at, stale: false };
}

function resetForTests() {
    if (timer) clearInterval(timer);
    snapshot = null; disabledReason = null; started = false; timer = null;
}

module.exports = { active, bars, disable, fetchSnapshot, history, quote, refresh, resetForTests, start, status, validSnapshot };
