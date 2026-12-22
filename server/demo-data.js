'use strict';

const { basePrice, priceAt } = require('./demo-seed');
const { universeHistory: universeReplay } = require('./demo-replay');
const { calculateMetrics } = require('./algo-trader/equity');
const demoMarketData = require('./demo-market-data');
const { UNIVERSE } = require('./demo-market-symbols');

// Live rule values the demo research panel fills in. Profile keys overlay these so the rules match the sample standard profile.
const DEMO_RULE_VALUES = Object.freeze({
    swing_trend_following: {
        fast_period: 20, slow_period: 50, minimum_slope_pct: 0.002,
        hard_stop_pct: 0.06, trailing_stop_pct: 0.045, trailing_activation_pct: 0.02,
        minimum_hold_sessions: 3, maximum_holding_sessions: 15,
    },
    swing_momentum: {
        top_n: 3, minimum_score_spread: 0.04, minimum_time_series_return: 0.02, minimum_hold_sessions: 3,
        hard_stop_pct: 0.06, trailing_stop_pct: 0.045, trailing_activation_pct: 0.02,
    },
    swing_mean_reversion: {
        stretch_pct: 0.06, lookback_days: 15, minimum_stretch_days: 2, long_rsi_max: 40, short_rsi_min: 60,
        slope_mode: 'off', slope_lookback_days: 5, max_reference_slope_pct: 0.025, slope_volatility_multiple: 2,
        regime_filter: 'er', efficiency_ratio_period: 20, efficiency_ratio_max: 0.42, mean_target_fraction: 0.8,
        maximum_holding_sessions: 10, hard_stop_pct: 0.07, trailing_stop_pct: 0.05, trailing_activation_pct: 0.02,
    },
    swing_multi_factor: { top_n: 3, minimum_hold_sessions: 3, hard_stop_pct: 0.06 },
    swing_llm_driven: { minimum_confidence: 80 },
    intraday_trend_following: {
        fast_period: 9, slow_period: 21, hard_stop_pct: 0.011, trailing_stop_pct: 0.008, trailing_activation_pct: 0.005,
    },
    intraday_momentum: {
        lookback: 12, minimum_return: 0.015, minimum_volume_ratio: 1.2,
        hard_stop_pct: 0.011, trailing_stop_pct: 0.008, trailing_activation_pct: 0.005,
    },
    intraday_mean_reversion: {
        max_reference_slope_pct: 0.005, minimum_dip_pct: 0.014, minimum_bounce_pct: 0.002,
        minimum_rip_pct: 0.014, minimum_volume_ratio: 1.3,
        hard_stop_pct: 0.011, trailing_stop_pct: 0.008, trailing_activation_pct: 0.005,
    },
    weekly_trend_following: {
        fast_period: 35, slow_period: 140, hard_stop_pct: 0.06, trailing_stop_pct: 0.045, trailing_activation_pct: 0.02,
        maximum_holding_sessions: 10,
    },
    weekly_momentum: {
        lookback: 70, minimum_return: 0.03, minimum_volume_ratio: 1.2,
        hard_stop_pct: 0.06, trailing_stop_pct: 0.045, trailing_activation_pct: 0.02, maximum_holding_sessions: 10,
    },
    weekly_mean_reversion: {
        minimum_dip_pct: 0.03, reference_bars: 70, minimum_rip_pct: 0.03, max_reference_slope_pct: 0.02,
        slope_lookback_bars: 35, higher_low_bars: 1, minimum_bounce_pct: 0.003, minimum_fade_pct: 0.003,
        hard_stop_pct: 0.06, trailing_stop_pct: 0.045, trailing_activation_pct: 0.02, maximum_holding_sessions: 10,
    },
});

// Portfolio/equity performance stays simulated; market quotes and price charts can use the cached Yahoo snapshot.

const HISTORY_RANGES = Object.freeze({
    '1d': { duration: 14.5 * 60 * 60_000, points: 48, drift: 0.004, volatility: 0.008 },
    '1w': { duration: 7 * 24 * 60 * 60_000, points: 56, drift: 0.018, volatility: 0.018 },
    '1mo': { duration: 30 * 24 * 60 * 60_000, points: 60, drift: 0.045, volatility: 0.035 },
    '1y': { duration: 365 * 24 * 60 * 60_000, points: 80, drift: 0.19, volatility: 0.09 },
    '5y': { duration: 1826 * 24 * 60 * 60_000, points: 96, drift: 0.62, volatility: 0.19 },
});

function seed(value) {
    return [...String(value)].reduce((sum, character) => ((sum * 31) + character.charCodeAt(0)) % 997, 17);
}

function date(value) {
    const result = value instanceof Date ? value : new Date(value);
    return Number.isNaN(result.getTime()) ? new Date() : result;
}

// Seeded random walk: each key always draws the same path, and the path has no fixed cycle.
function randomWalk(key, count, step) {
    let state = seed(key) + 1;
    let value = 0;
    return Array.from({ length: count }, () => {
        state = (state * 16807) % 2147483647;
        value = value * 0.98 + (state / 2147483647 - 0.5) * step;
        return value;
    });
}

function series(base, symbol, range, now, valueField = 'price_eur') {
    const config = HISTORY_RANGES[range];
    if (!config) return null;
    const end = now.getTime();
    const start = end - config.duration;
    const phase = seed(symbol) / 997 * Math.PI * 2;
    const down = seed(`${symbol}:direction`) % 3 === 0 ? -1 : 1;
    return Array.from({ length: config.points }, (_, index) => {
        const progress = index / (config.points - 1);
        const wave = Math.sin(progress * Math.PI * 10 + phase) * Math.sin(progress * Math.PI);
        const price = base * (1 - down * config.drift + down * config.drift * progress + wave * config.volatility);
        const recordedAt = new Date(start + config.duration * progress).toISOString();
        return { [valueField]: Number(price.toFixed(4)), recorded_at: recordedAt, quote_time: recordedAt };
    });
}

function universePayload(nowValue = new Date()) {
    const now = date(nowValue);
    const timestamp = now.toISOString();
    const yahooActive = demoMarketData.active();
    return {
        demo_mode: true,
        selection_status: 'ready',
        selection_date: timestamp.slice(0, 10),
        selector_as_of: timestamp.slice(0, 10),
        last_scan_at: timestamp,
        market_state: 'OPEN',
        symbol_count: UNIVERSE.length,
        quote_status: 'ok',
        quote_feed: yahooActive ? 'Yahoo Finance historical' : 'Simulated data',
        market_data_source: yahooActive ? 'yahoo_finance' : 'simulated',
        quotes_observed_at: yahooActive ? demoMarketData.status().observed_at || timestamp : timestamp,
        quote_error: null,
        symbols: UNIVERSE.map(item => {
            const yahoo = yahooActive ? demoMarketData.quote(item.symbol, now.getTime()) : null;
            const midpoint = yahoo?.price ?? priceAt(item.symbol, now.getTime());
            const spread = yahoo ? 0 : midpoint * 0.0006;
            return {
                symbol: item.symbol,
                category: item.category,
                sector: item.sector,
                quote: {
                    midpoint,
                    bid: midpoint - spread / 2,
                    ask: midpoint + spread / 2,
                    timestamp: yahoo?.timestamp || timestamp,
                    source: yahoo ? 'yahoo_finance' : 'simulated',
                },
            };
        }),
    };
}

function universeHistory(symbol, range, nowValue = new Date()) {
    const normalizedSymbol = String(symbol).toUpperCase();
    const yahooHistory = demoMarketData.history(normalizedSymbol, range, nowValue);
    if (yahooHistory) return yahooHistory;
    if (normalizedSymbol === 'SPCX' || normalizedSymbol === 'ANT') {
        // Do not keep serving a stale Yahoo fixture after the provider trips its fallback.
        const base = normalizedSymbol === 'SPCX' ? 13 : 36;
        const now = date(nowValue);
        const points = series(base, normalizedSymbol, range, now, 'price')?.map(({ price, recorded_at }) => ({ price, recorded_at })) || [];
        return points.length ? { demo_mode: true, source: 'simulated', points, start_at: points[0].recorded_at, end_at: points.at(-1).recorded_at, observed_at: now.toISOString(), stale: false } : null;
    }
    const item = UNIVERSE.find(row => row.symbol === normalizedSymbol);
    if (!item || !HISTORY_RANGES[range]) return null;
    const now = date(nowValue);
    // Real history from the demo replay, the same chart the dashboard shows for this name.
    const replayed = universeReplay(normalizedSymbol, range, now.getTime());
    const base = basePrice(item.symbol);
    const points = replayed || series(base, normalizedSymbol, range, now, 'price')
        .map(({ price, recorded_at }) => ({ price, recorded_at }));
    return { demo_mode: true, source: 'simulated', points, start_at: points[0].recorded_at, end_at: points[points.length - 1].recorded_at, observed_at: now.toISOString(), stale: false };
}

// Demo account history in the same shape as the recorded snapshots: one close per day, plus
// 5-minute points around the clock for the last 36 hours. The last point is the headline value.
// The path is a seeded random walk on a rising trend, so it does not repeat a fixed cycle.
function equityHistory(account, now) {
    const start = account === 'options' ? 38_000 : account === 'momentum' ? 60_000 : 100_000;
    const end = now.getTime();
    const positionCount = account === 'options' ? 3 : account === 'momentum' ? 6 : 5;
    const row = (time, kind, equity) => {
        const timestamp = new Date(time).toISOString();
        return {
            date: timestamp.slice(0, 10), timestamp, snapshot_kind: kind, equity: Number(equity.toFixed(2)),
            cash: Number((equity * 0.31).toFixed(2)), invested: Number((equity * 0.69).toFixed(2)), position_count: positionCount,
        };
    };
    // Closes stop before the intraday window, so the two series never overlap, as in the recorded history.
    const days = 118;
    const annualReturn = account === 'options' ? 0.13 : account === 'momentum' ? (1.02 ** 12) - 1 : account === 'smart' ? 0.50 : 0.20;
    const historyDays = days + 2;
    const trend = progress => start * (1 + annualReturn) ** (progress * historyDays / 365);
    const dailyWalk = randomWalk(`${account}:close`, days, 0.006);
    const firstOffset = dailyWalk[0];
    const lastOffset = dailyWalk.at(-1);
    const closes = Array.from({ length: days }, (_, index) => {
        const progress = index / (days - 1);
        const offset = dailyWalk[index] - (firstOffset + (lastOffset - firstOffset) * progress);
        return row(end - (days + 2 - index) * 86_400_000, 'close', trend(progress) * (1 + offset));
    });
    const latest = trend(1);
    const intradayWalk = randomWalk(`${account}:intraday`, 36 * 12, 0.0025);
    // The walk is shifted so the last 5-minute point is the headline value.
    const anchor = intradayWalk[intradayWalk.length - 1];
    const intraday = intradayWalk.map((offset, index) => {
        const time = end - (36 * 12 - 1 - index) * 5 * 60_000;
        return row(time, 'intraday', latest * (1 + offset - anchor));
    });
    return [...closes, ...intraday];
}

// Fourteen weekly runs, so the research archive shows two pages of ten.
function researchHistory(now) {
    return Array.from({ length: 14 }, (_, index) => {
        const day = new Date(now.getTime() - (13 - index) * 7 * 86_400_000);
        const dateValue = day.toISOString().slice(0, 10);
        return {
            date: dateValue,
            created_at: day.toISOString(),
            status: 'completed',
            result: ['Momentum basket validated', 'Mean-reversion parameters updated', 'Volatility filter improved', 'Risk limits reviewed', 'Weekly strategy scan complete'][index % 5],
            portfolio_status: 'simulated',
            active_trials: 12 + (index % 5) * 2,
            promoted: index % 5 === 1 ? 0 : 1,
            staged: 2,
            portfolio_return_pct: Number((1.2 + (index % 5) * 0.46).toFixed(2)),
            strategy_fitness: [
                { name: 'momentum', fitness: 0.31 + (index % 5) * 0.015, delta_vs_previous: 0.02 },
                { name: 'mean_reversion', fitness: 0.22 + (index % 5) * 0.009, delta_vs_previous: 0.01 },
            ],
        };
    }).reverse();
}

function algoPayload(accountType = 'equity', nowValue = new Date()) {
    const now = date(nowValue);
    const history = equityHistory(accountType, now);
    const first = history[0].equity;
    const latest = history[history.length - 1].equity;
    const dailyPnl = Number((latest - history[history.length - 2].equity).toFixed(2));
    const metrics = {
        starting_equity: first,
        equity: latest,
        total_pnl: Number((latest - first).toFixed(2)),
        total_return_pct: (latest / first - 1) * 100,
        daily_pnl: dailyPnl,
        daily_pnl_pct: (dailyPnl / history[history.length - 2].equity) * 100,
        max_drawdown_pct: -1.86,
        sharpe_ratio: 1.42,
    };
    const strategies = accountType === 'options'
        ? ['options_vrp', 'options_llm_driven', 'options_directional_overlay']
        : ['momentum', 'mean_reversion', 'swing_llm_driven'];
    const scorecard = {
        status: 'ready',
        source: 'simulated demo fills',
        message: 'Example strategy results for preview only.',
        known_strategies: strategies,
        strategies: strategies.map((strategy, index) => ({
            strategy,
            complete: true,
            latest_activity: { action: index === 1 ? 'SELL' : 'BUY', symbol: ['NVDA', 'AAPL', 'MSFT'][index], at: now.toISOString(), qty: index + 2, status: 'simulated' },
            latest_pnl_eur: [42.8, -13.4, 28.1][index],
            latest_pnl_pct: [0.68, -0.22, 0.41][index],
            cumulative_pnl_eur: [286.5, 94.2, 173.8][index],
            cumulative_pnl_pct: [4.1, 1.4, 2.7][index],
        })),
    };
    const research = researchHistory(now);
    return {
        demo_mode: true,
        account: {
            mode: 'paper',
            market_state: 'OPEN', market_status: 'OPEN',
            regime: 'risk_on', volatility_state: 'normal', regime_engine: 'demo simulation',
            last_scan_at: now.toISOString(), last_scan_status: 'complete',
            entries_paused: true,
            entry_pause_reasons: ['Demo mode uses simulated data; no orders are sent.'],
            active_strategies: strategies,
            active_strategies_label: 'Example strategies',
            universe_count: UNIVERSE.length,
        },
        performance: { history, metrics },
        strategy_performance: scorecard,
        activity: [
            { at: now.toISOString(), kind: 'scan', title: 'Demo portfolio scan', detail: 'Sample market conditions · simulated only', status: 'simulated' },
            { at: new Date(now.getTime() - 22 * 60_000).toISOString(), kind: 'signal', title: 'Demo BUY signal · NVDA', detail: 'Momentum setup passed example score filters', status: 'simulated' },
            { at: new Date(now.getTime() - 51 * 60_000).toISOString(), kind: 'order', title: 'Demo paper fill · AAPL', detail: 'Mean-reversion sample · 3 shares · no broker order', status: 'simulated' },
            { at: new Date(now.getTime() - 96 * 60_000).toISOString(), kind: 'research', title: 'Demo research completed', detail: 'Weekly strategy scan · sample result', status: 'completed' },
        ],
        research: { latest: research[0], history: research, optimizer: { latest: null, history: [] } },
        settings: { strategies: Object.fromEntries(strategies.map(strategy => [strategy, {}])) },
        ...(accountType === 'options' ? { account_type: 'options', settings_readonly_fields: [] } : {}),
    };
}

function smartPayload(nowValue = new Date()) {
    const now = date(nowValue);
    const timestamp = now.toISOString();
    const previousScan = new Date(now.getTime() - 5 * 60_000).toISOString();
    const entryTime = new Date(now.getTime() - 24 * 60 * 60_000).toISOString();
    const history = equityHistory('smart', now).map(row => ({
        ...row,
        cash: Number((row.equity * 0.69).toFixed(2)),
        invested: Number((row.equity * 0.31).toFixed(2)),
        position_count: 1,
    }));
    const decisions = [
        {
            date: timestamp.slice(0, 10), timestamp, symbol: 'ANT',
            bar_timestamp: new Date(now.getTime() - 5 * 60_000).toISOString(),
            state: 'flat', composite: null, reason: 'waiting for 20 completed sessions for H20',
            order: null, submitted: false,
        },
        {
            date: timestamp.slice(0, 10), timestamp: previousScan, symbol: 'SPCX',
            bar_timestamp: new Date(now.getTime() - 10 * 60_000).toISOString(),
            state: 'long', composite: 0.64, reason: 'position held; no profit target reached',
            order: null, submitted: false,
        },
        {
            date: entryTime.slice(0, 10), timestamp: entryTime, symbol: 'SPCX',
            bar_timestamp: new Date(now.getTime() - 24 * 60 * 60_000 - 5 * 60_000).toISOString(),
            state: 'long', composite: 0.61, reason: 'h20_pullback_entry',
            entry: { drawdown_pct: 6.7, target_deployment_pct: 30 },
            order: { symbol: 'SPCX', side: 'buy', qty: '242', limit_price: '123.80' },
            submitted: false,
        },
    ];
    const activeStrategy = 'smart';
    return {
        demo_mode: true,
        account_type: 'smart',
        account: {
            mode: 'paper',
            market_state: 'OPEN', market_status: 'OPEN', session_phase: 'REGULAR',
            regime: 'long', symbol_states: { SPCX: 'long', ANT: 'flat' },
            volatility_state: 'not used', regime_engine: 'H20 pullback',
            last_scan_at: timestamp, last_scan_status: 'ok',
            entries_paused: true,
            entry_pause_reasons: ['Demo mode uses simulated data; no orders are sent.'],
            active_strategies: [activeStrategy],
            active_strategies_label: 'SPCX + ANT pullback candidate',
            universe_count: 2,
        },
        performance: {
            history,
            latest_snapshot: history.at(-1) || null,
            metrics: calculateMetrics(history),
        },
        strategy_performance: {
            status: 'ready',
            strategies: [{
                strategy: activeStrategy, latest_activity: timestamp,
                latest_pnl_eur: null, latest_pnl_pct: null,
                cumulative_pnl_eur: null, cumulative_pnl_pct: null, complete: true,
            }],
            known_strategies: [activeStrategy], fx_rate: null,
        },
        activity: [
            { at: timestamp, kind: 'signal', title: 'Smart ANT H20 warm-up', detail: 'Waiting for 20 completed sessions · simulated only', status: 'flat' },
            { at: previousScan, kind: 'signal', title: 'Smart SPCX position held', detail: 'No profit target reached · simulated only', status: 'long' },
            { at: entryTime, kind: 'order', title: 'Demo Smart buy 242 SPCX', detail: 'Limit 123.80 · simulated fill only', status: 'simulated' },
        ],
        research: {
            history: decisions.map(item => ({
                ...item,
                created_at: item.timestamp,
                result: `${item.reason} · factor ${item.composite === null ? 'n/a' : item.composite.toFixed(2)} · ${item.state.toUpperCase()}`,
            })),
        },
        settings: {},
        settings_readonly_fields: [],
    };
}

function momentumPayload(nowValue = new Date()) {
    const now = date(nowValue);
    const history = equityHistory('momentum', now);
    history.forEach((row, index) => {
        const previous = history[index - 1];
        row.daily_pnl = previous ? Number((row.equity - previous.equity).toFixed(2)) : null;
        row.daily_pnl_pct = previous?.equity ? row.daily_pnl / previous.equity * 100 : null;
    });
    const latest = history.at(-1);
    const previousDay = [...history].reverse().find(row => row.date < latest.date) || history.at(-2) || latest;
    const lastEquity = previousDay.equity;
    const metrics = calculateMetrics(history);
    metrics.daily_pnl = Number((latest.equity - lastEquity).toFixed(2));
    metrics.daily_pnl_pct = lastEquity > 0 ? metrics.daily_pnl / lastEquity * 100 : null;

    const basket = [
        { symbol: 'NVDA', momentum_6m: 0.48 },
        { symbol: 'AMD', momentum_6m: 0.36 },
        { symbol: 'META', momentum_6m: 0.31 },
        { symbol: 'MSFT', momentum_6m: 0.24 },
        { symbol: 'GOOGL', momentum_6m: 0.19 },
        { symbol: 'AMZN', momentum_6m: 0.16 },
    ].map(row => ({ ...row, weight: 1 / 6, close: Number(priceAt(row.symbol, now.getTime()).toFixed(2)) }));
    const perPositionValue = latest.equity * 0.68 / basket.length;
    const positions = basket.map((row, index) => {
        const currentPrice = priceAt(row.symbol, now.getTime());
        const qty = Math.max(1, Math.floor(perPositionValue / currentPrice));
        const avgEntryPrice = currentPrice * (index === 4 ? 1.012 : 1 - (0.018 + index * 0.004));
        const marketValue = qty * currentPrice;
        const unrealizedPl = qty * (currentPrice - avgEntryPrice);
        return {
            symbol: row.symbol, qty, avg_entry_price: Number(avgEntryPrice.toFixed(2)), current_price: Number(currentPrice.toFixed(2)),
            market_value: Number(marketValue.toFixed(2)), unrealized_pl: Number(unrealizedPl.toFixed(2)),
            unrealized_plpc: (currentPrice - avgEntryPrice) / avgEntryPrice,
        };
    });
    const quarter = Math.floor(now.getUTCMonth() / 3) + 1;
    const quarterStart = Date.UTC(now.getUTCFullYear(), (quarter - 1) * 3, 1, 15);
    const rebalanceAt = Math.min(now.getTime() - 60 * 60_000, quarterStart + 3 * 86_400_000);
    return {
        demo_mode: true, available: true, account: 'momentum', generated_at: now.toISOString(),
        equity: latest.equity,
        cash: Number((latest.equity - positions.reduce((total, row) => total + row.market_value, 0)).toFixed(2)),
        last_equity: lastEquity,
        history, metrics, positions, basket,
        latest_quarter: `${now.getUTCFullYear()}-Q${quarter}`,
        last_quarter: `${now.getUTCFullYear()}-Q${quarter}`,
        last_rebalance: new Date(rebalanceAt).toISOString(), quarter_orders: basket.length,
        activity: [
            { at: new Date(now.getTime() - 35 * 60_000).toISOString(), kind: 'order', title: `Demo BUY ${basket[0].symbol}`, detail: 'limit order · simulated quarterly rebalance · filled', status: 'simulated' },
            { at: new Date(now.getTime() - 2 * 86_400_000).toISOString(), kind: 'order', title: `Demo BUY ${basket[1].symbol}`, detail: 'limit order · simulated quarterly rebalance · filled', status: 'simulated' },
            { at: new Date(now.getTime() - 6 * 86_400_000).toISOString(), kind: 'order', title: `Demo SELL ${basket[5].symbol}`, detail: 'limit order · sample rebalance activity · filled', status: 'simulated' },
        ],
    };
}

// Research lab overview with no Algo Trader data behind it: the same strategy list and limits, nothing to tune or run.
function labOverview(account = 'options') {
    const { EQUITY_PRESET_NAMES, EQUITY_STRATEGIES, LIMITS, LabError, OPTIONS_STRATEGIES, equityPresetParameters, equityProfileKeys, filledRules } = require('./algo-trader/research-lab');
    if (account !== 'options' && account !== 'equity') throw new LabError('account must be options or equity');
    const base = {
        account,
        limits: { maxUnderlyings: LIMITS.maxUnderlyings, minFreeMemoryMb: LIMITS.minFreeMemoryMb, earliestStart: LIMITS.earliestStart, concurrentJobs: 1 },
        active_job: null,
        start_available: false,
        // Demo shows the lab and its sample profiles; runs, plan changes and saved profiles are refused.
        read_only: true,
    };
    if (account === 'options') {
        return { ...base, strategies: OPTIONS_STRATEGIES.map(id => ({ id, account, parameters: {}, tunable: [], profiles: [], history: [] })) };
    }
    // The demo's live values are the standard profile, so the profile table reads like the real one.
    const strategies = EQUITY_STRATEGIES.map(id => {
        const keys = equityProfileKeys(id);
        const profiles = keys.length
            ? EQUITY_PRESET_NAMES.map(name => ({ name, builtin: true, parameters: equityPresetParameters(name, {}, id) }))
            : [];
        const parameters = profiles[0]?.parameters || {};
        const ruleValues = { ...(DEMO_RULE_VALUES[id] || {}), ...parameters };
        return {
            id, account, parameters: ruleValues, tunable: keys, profiles, history: [],
            rules: filledRules(id, ruleValues),
        };
    });
    return { ...base, strategies };
}

// Sample job logs for the demo, in the shape the research page reads. The real ones are written by the scheduled jobs.
function dataStatusPayload(nowValue = new Date()) {
    const now = date(nowValue).getTime();
    const minutesAgo = minutes => new Date(now - minutes * 60_000).toISOString();
    return {
        demo_mode: true,
        theta: null,
        logs: [
            { name: 'equity-simulation.log', size_bytes: 38_200, modified_at: minutesAgo(14 * 60), last_line: 'AutoResearch finished: status=completed', last_error: null },
            { name: 'health.log', size_bytes: 210_400, modified_at: minutesAgo(12), last_line: '{"ok": true, "equity_ok": true}', last_error: null },
            { name: 'llm-silent-run.log', size_bytes: 88_100, modified_at: minutesAgo(95), last_line: 'Signal snapshot published', last_error: null },
            { name: 'options-history-capture.log', size_bytes: 2_310, modified_at: minutesAgo(26 * 60), last_line: 'Alpaca options close capture ok: captured 117 of 117, failed 0.', last_error: null },
            { name: 'rotate.log', size_bytes: 112, modified_at: minutesAgo(9 * 60), last_line: 'rotated: none', last_error: null },
        ],
    };
}

module.exports = { labOverview, universePayload, universeHistory, algoPayload, smartPayload, momentumPayload, dataStatusPayload };
