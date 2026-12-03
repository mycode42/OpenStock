const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { buildSmartGrowthAdjustment } = require('../server/algo-trader/smart-growth-adjustment');

let renderAccountPage;
let stockChartPoints;

test('Smart stock chart ranges filter the fetched history to the selected window', async () => {
    if (!stockChartPoints) {
        ({ stockChartPoints } = await import(pathToFileURL(path.join(__dirname, '..', 'www', 'modules', 'algo-trader', 'equity-chart.js')).href));
    }
    const history = { points: [
        { price: 90, recorded_at: '2026-01-01T14:30:00.000Z' },
        { price: 95, recorded_at: '2026-08-01T14:30:00.000Z' },
        { price: 100, recorded_at: '2026-10-01T14:30:00.000Z' },
        { price: 101, recorded_at: '2026-11-10T14:30:00.000Z' },
        { price: 102, recorded_at: '2026-12-01T14:30:00.000Z' },
    ] };
    assert.deepEqual(stockChartPoints(history, '1D').map(point => point.price), [102]);
    assert.deepEqual(stockChartPoints(history, '1W').map(point => point.price), [102]);
    assert.deepEqual(stockChartPoints(history, '1M').map(point => point.price), [101, 102]);
    assert.deepEqual(stockChartPoints(history, '3M').map(point => point.price), [100, 101, 102]);
    assert.deepEqual(stockChartPoints(history, 'ALL').map(point => point.price), [90, 95, 100, 101, 102]);
});

test('Equity and Smart history are retried automatically after an early startup failure', async t => {
    const previousDocument = global.document;
    const previousWindow = global.window;
    const delayed = [];
    global.document = {
        baseURI: 'http://localhost/',
        hidden: false,
        getElementById: () => null,
        addEventListener() {},
    };
    global.window = {
        location: { hash: '', search: '' },
        requestAnimationFrame(callback) { callback(); },
        setTimeout(callback) { delayed.push(callback); return delayed.length; },
    };
    t.after(() => {
        if (previousDocument === undefined) delete global.document;
        else global.document = previousDocument;
        if (previousWindow === undefined) delete global.window;
        else global.window = previousWindow;
    });

    const { createAlgoTrader } = await import(pathToFileURL(path.join(__dirname, '..', 'www', 'modules', 'algo-trader.js')).href);
    let historyRequests = 0;
    let accountRequests = 0;
    const request = async (url, _options, onError) => {
        if (url.startsWith('/algo-trader?account=')) {
            accountRequests += 1;
            return {
                account: {},
                performance: { history: [], latest_snapshot: { timestamp: '2026-12-03T20:00:00Z' } },
                strategy_performance: { status: accountRequests === 1 ? 'partial' : 'ready' },
            };
        }
        if (url.startsWith('/algo-trader/performance-history?')) {
            historyRequests += 1;
            if (historyRequests === 1) {
                onError?.('Algo Trader setup is still initializing');
                return null;
            }
            return { history: [{ timestamp: '2026-12-03T20:00:00Z', equity: 100_000 }] };
        }
        return null;
    };
    const page = createAlgoTrader({ request, charts: {} });

    await page.load();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(delayed.length, 1);
    delayed.shift()();
    await new Promise(resolve => setImmediate(resolve));

    assert.equal(accountRequests, 2);
    assert.equal(historyRequests, 2);
});

test('Smart account checks one selected pair and shows its result without candidate history', async () => {
    if (!renderAccountPage) {
        ({ renderAccountPage } = await import(pathToFileURL(path.join(__dirname, '..', 'www', 'modules', 'algo-trader', 'account-view.js')).href));
        ({ stockChartPoints } = await import(pathToFileURL(path.join(__dirname, '..', 'www', 'modules', 'algo-trader', 'equity-chart.js')).href));
    }
    const charts = {
        interactiveChartSvg: ({ className, ariaLabel, selectable, overlays }) => `<svg class="${className}" aria-label="${ariaLabel}" data-test-selectable="${selectable}">${overlays || ''}</svg>`,
    };
    const snapshot = {
        demo_mode: true,
        account: {},
        performance: {
            metrics: { equity: 100_000, total_return_pct: 0, total_pnl: 0, daily_pnl: 0, daily_pnl_pct: 0, max_drawdown_pct: null, sharpe_ratio: null },
            history: [],
        },
        activity: [],
        positions: [],
    };
    const stockCharts = Object.fromEntries(['SPCX', 'ANT'].map((symbol, index) => [symbol, {
        source_label: 'Yahoo Finance · yfinance · through 2026-12-02',
        points: [
            { price: 100 + index, recorded_at: '2026-11-02T14:30:00.000Z' },
            { price: 102 + index, recorded_at: '2026-11-03T14:30:00.000Z' },
        ],
    }]));
    const smartWithBuyPicked = renderAccountPage({
        mode: 'smart', snapshot, settings: {}, range: '1D', activityPage: 0, charts, stockCharts, stockChartRange: '1W',
        smartPair: { entry: { symbol: 'SPCX', side: 'buy', timestamp: '2026-11-02T14:30:00Z', price: 100, chart_range: '1W' } },
    }).html;
    const smart = renderAccountPage({
        mode: 'smart', snapshot, settings: {}, range: '1D', activityPage: 0, charts, stockCharts, stockChartRange: '1W',
        smartPair: {
            entry: { symbol: 'SPCX', side: 'buy', timestamp: '2026-11-02T14:30:00Z', price: 100, chart_range: '1D' },
            exit: { symbol: 'SPCX', side: 'sell', timestamp: '2026-11-03T14:30:00Z', price: 102, chart_range: '1W' },
            result: {
                entry: { symbol: 'SPCX', timestamp: '2026-11-02T14:30:00Z', price: 100, evaluation: { status: 'not_matched', reason: 'Price is 5.10% below H20; active minimum is 6.72%.', data_resolution: '1D' } },
                exit: { symbol: 'SPCX', timestamp: '2026-11-03T14:30:00Z', price: 102, evaluation: { status: 'matched', reason: 'SELL reached the full exit target.' } },
                proposal: { kind: 'test_entry_threshold', title: 'Test an entry threshold adjustment', changes: [{ parameter: 'entry_drawdown_min_pct', current: 6.716, proposed: 5.1 }], summary: 'Research replay only.' },
            },
        },
    }).html;
    const smartUnverified = renderAccountPage({
        mode: 'smart', snapshot, settings: {}, range: '1D', activityPage: 0, charts, stockCharts,
        smartPair: {
            result: {
                entry: { symbol: 'SPCX', timestamp: '2026-11-02T14:30:00Z', price: 100, evaluation: { status: 'unverified' } },
                exit: { symbol: 'SPCX', timestamp: '2026-11-03T14:30:00Z', price: 102, evaluation: { status: 'unverified' } },
                proposal: { title: 'Wait for a verified plan check', summary: 'The paired plan check is unverified.' },
            },
        },
    }).html;
    const equity = renderAccountPage({
        mode: 'equity', snapshot, settings: {}, range: '1D', activityPage: 0, charts, stockCharts,
    }).html;
    const liveSmart = renderAccountPage({
        mode: 'smart', snapshot: { ...snapshot, demo_mode: false }, settings: {}, range: '1D', activityPage: 0, charts, stockCharts,
        smartPair: { result: {
            id: 'pair-review-id',
            entry: { symbol: 'SPCX', timestamp: '2026-12-03T19:50:00Z', price: 137.11, evaluation: { status: 'matched', reason: 'BUY matches H20.' } },
            exit: { symbol: 'SPCX', timestamp: '2026-12-03T23:05:00Z', price: 140.66, evaluation: { status: 'matched', reason: 'SELL matches target.', sell_signal: 'sideways_trim', sell_targets: { sideways_trim: 138.48 } } },
            proposal: { title: 'Keep the current plan', summary: 'Both points match.' },
            execution_analysis: {
                available: true,
                explanation: 'SPCX BUY matches, but it is only 0.28% below the last fill; Smart requires 2.00%.',
                daemon: { selected_bar_scanned: false, last_processed_bar: '2026-12-03T17:15:00Z' },
                order_history: [{ side: 'buy', at: '2026-12-01T19:00:00Z', qty: 224, limit_price: 137.5 }],
                proposal: { label: 'minimum dip before Smart adds', current: 2, proposed: 0.25, summary: 'Test a 0.25% add dip.' },
                growth_adjustment: buildSmartGrowthAdjustment({ lastBuyPrice: 137.5, selectedPrice: 137.11, currentAddThresholdPct: 2 }),
            },
        } },
    }).html;
    const demoLiveSmart = renderAccountPage({
        mode: 'smart', snapshot, settings: {}, range: '1D', activityPage: 0, charts, stockCharts,
        smartPair: { result: {
            id: 'pair-review-id',
            entry: { symbol: 'SPCX', timestamp: '2026-12-03T19:50:00Z', price: 137.11, evaluation: { status: 'matched' } },
            exit: { symbol: 'SPCX', timestamp: '2026-12-03T23:05:00Z', price: 140.66, evaluation: { status: 'matched' } },
            execution_analysis: {
                available: true,
                explanation: 'A sample explanation.',
                proposal: { label: 'minimum dip before Smart adds', current: 2, proposed: 0.25, summary: 'Sample only.' },
            },
        } },
    }).html;
    const limitedHistorySmart = renderAccountPage({
        mode: 'smart', snapshot: { ...snapshot, demo_mode: false }, settings: {}, range: '1D', activityPage: 0, charts, stockCharts,
        smartPair: { result: {
            entry: { symbol: 'ANT', timestamp: '2026-12-03T19:50:00Z', price: 10.4, evaluation: {
                status: 'matched', reference_basis: 'available_history_high', reference_sessions_used: 8,
                reason: 'Research comparison only; live Smart still requires 20 sessions for H20.',
                parameters: { reference_sessions: 20, entry_drawdown_min_pct: 6.72, entry_drawdown_max_pct: 26.61, session_range_location_max_pct: 50 },
            } },
            exit: { symbol: 'ANT', timestamp: '2026-12-03T23:05:00Z', price: 10.8, evaluation: { status: 'matched', reason: 'SELL matches target.' } },
            proposal: { title: 'Keep the current plan', summary: 'Both points match.' },
            execution_analysis: { available: false },
        } },
    }).html;

    assert.match(smart, /Smart account stock charts/);
    assert.match(smart, /Yahoo Finance · yfinance · through 2026-12-02/);
    assert.doesNotMatch(smart, /Simulated bars/);
    assert.match(smart, /SPCX stock price history/);
    assert.match(smart, /ANT stock price history/);
    assert.match(smart, /SPCX stock price history for 1W/);
    assert.match(smart, /data-test-selectable="true"/);
    assert.match(smart, /RESEARCH/);
    assert.match(smart, /Check a pair/);
    assert.match(smart, /Every checked pair is kept for research/);
    assert.match(smart, /BUY · NO MATCH/);
    assert.match(smart, /SELL · MATCH/);
    assert.match(smart, /Price is 5\.10% below H20; active minimum is 6\.72%/);
    assert.match(smart, /SELL reached the full exit target/);
    assert.match(smart, /3M and ALL demo checks use daily Yahoo Finance candles/);
    assert.match(smart, /Try a small entry tweak/);
    assert.match(smart, /Try H20 entry minimum: 6\.72% → 5\.10%/);
    assert.equal((smart.match(/smart-candidate-chart-marker/g) || []).length, 2);
    assert.match(smart, /smart-candidate-chart-marker buy/);
    assert.match(smart, /smart-candidate-chart-marker sell/);
    assert.match(smart, /class="card algo-panel algo-smart-research-panel"/);
    assert.ok(smart.indexOf('COORDINATOR') < smart.indexOf('class="card algo-panel algo-smart-research-panel"'));
    assert.match(smartWithBuyPicked, /BUY picked\. Now click a later SPCX point for SELL/);
    assert.doesNotMatch(smart, /Use as BUY|Use as SELL|data-smart-pair-kind|data-smart-candidate-save|Save entry|Save exit|candidate-history|smart-candidate-pagination/);
    assert.match(smartUnverified, /Research idea · Let’s get a clearer read/);
    assert.match(smartUnverified, /We couldn’t get a clear read on this pair, so there’s nothing to change yet\./);
    assert.match(smartUnverified, /Checking a pair never places an order\./);
    assert.doesNotMatch(smartUnverified, /The paired plan check is unverified, so there is not enough evidence/);
    assert.match(liveSmart, /BUY · MATCH/);
    assert.match(liveSmart, /SELL · MATCH/);
    assert.match(liveSmart, /Research idea · Try a smaller add dip/);
    assert.match(liveSmart, /Test a 0\.25% add dip/);
    assert.doesNotMatch(liveSmart, /Both points fit the current plan\. No tweak needed\./);
    assert.match(liveSmart, /Why Smart passed on this add/);
    assert.match(liveSmart, /Smart requires 2\.00%/);
    assert.match(liveSmart, /Latest submitted BUY in daemon history/);
    assert.match(liveSmart, /Latest daemon bar/);
    assert.match(liveSmart, /Growth-adjusted research/);
    assert.match(liveSmart, /0\.455% per trading session/);
    assert.match(liveSmart, /1\.18% below path/);
    assert.match(liveSmart, /2 sessions/);
    assert.match(liveSmart, /Would qualify/);
    assert.match(liveSmart, /It does not change live settings or place orders/);
    assert.match(liveSmart, /Suggested setting · minimum dip before Smart adds/);
    assert.match(liveSmart, /data-smart-apply-proposal="pair-review-id"/);
    assert.match(liveSmart, /name="order_token"/);
    assert.doesNotMatch(demoLiveSmart, /data-smart-apply-proposal=/);
    assert.match(demoLiveSmart, /Live setting changes are unavailable in demo mode/);
    assert.match(limitedHistorySmart, /Available high · 8\/20 sessions/);
    assert.match(limitedHistorySmart, /Research comparison only; live Smart still requires 20 sessions for H20/);
    assert.match(smart, /data-stock-range="1D" aria-pressed="false">1D/);
    assert.match(smart, /data-stock-range="1W" aria-pressed="true">1W/);
    assert.match(smart, /data-stock-range="1M" aria-pressed="false">1M/);
    assert.match(smart, /data-stock-range="3M" aria-pressed="false">3M/);
    assert.match(smart, /data-stock-range="ALL" aria-pressed="false">ALL/);
    assert.doesNotMatch(equity, /algo-smart-stock-charts/);
});
