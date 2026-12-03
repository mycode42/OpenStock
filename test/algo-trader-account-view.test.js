const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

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
                entry: { symbol: 'SPCX', timestamp: '2026-11-02T14:30:00Z', price: 100, evaluation: { status: 'not_matched', reason: 'Price is 5.10% below H20; active minimum is 6.72%.' } },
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
    assert.match(smartUnverified, /Just a research check\. Live settings stay put; no orders are placed\./);
    assert.doesNotMatch(smartUnverified, /The paired plan check is unverified, so there is not enough evidence/);
    assert.match(smart, /data-stock-range="1D" aria-pressed="false">1D/);
    assert.match(smart, /data-stock-range="1W" aria-pressed="true">1W/);
    assert.match(smart, /data-stock-range="1M" aria-pressed="false">1M/);
    assert.match(smart, /data-stock-range="3M" aria-pressed="false">3M/);
    assert.match(smart, /data-stock-range="ALL" aria-pressed="false">ALL/);
    assert.doesNotMatch(equity, /algo-smart-stock-charts/);
});
