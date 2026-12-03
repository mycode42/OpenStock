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

test('Smart account performance includes selectable SPCX and ANT charts and research candidates', async () => {
    if (!renderAccountPage) {
        ({ renderAccountPage } = await import(pathToFileURL(path.join(__dirname, '..', 'www', 'modules', 'algo-trader', 'account-view.js')).href));
        ({ stockChartPoints } = await import(pathToFileURL(path.join(__dirname, '..', 'www', 'modules', 'algo-trader', 'equity-chart.js')).href));
    }
    const charts = {
        interactiveChartSvg: ({ className, ariaLabel, selectable, overlays }) => `<svg class="${className}" aria-label="${ariaLabel}" data-test-selectable="${selectable}">${overlays || ''}</svg>`,
    };
    const snapshot = {
        account: {},
        performance: {
            metrics: { equity: 100_000, total_return_pct: 0, total_pnl: 0, daily_pnl: 0, daily_pnl_pct: 0, max_drawdown_pct: null, sharpe_ratio: null },
            history: [],
        },
        activity: [],
        positions: [],
    };
    const stockCharts = Object.fromEntries(['SPCX', 'ANT'].map((symbol, index) => [symbol, {
        points: [
            { price: 100 + index, recorded_at: '2026-11-02T14:30:00.000Z' },
            { price: 102 + index, recorded_at: '2026-11-03T14:30:00.000Z' },
        ],
    }]));
    const smart = renderAccountPage({
        mode: 'smart', snapshot, settings: {}, range: '1D', activityPage: 0, charts, stockCharts, stockChartRange: '1W',
        smartCandidates: {
            candidates: [{ id: 'candidate-1', kind: 'entry', symbol: 'SPCX', side: 'buy', timestamp: '2026-11-03T14:30:00Z', price: 102, chart_range: '1W', closed: true, evaluation: { status: 'matched', reason: 'Matches H20.', parameters: { reference_sessions: 20, entry_drawdown_min_pct: 6.716, entry_drawdown_max_pct: 20.456, session_range_location_max_pct: 50 } } }],
            selection: { symbol: 'SPCX', timestamp: '2026-11-03T14:30:00Z', price: 102, chart_range: '1W' },
        },
    }).html;
    const smartWithOpenEntry = renderAccountPage({
        mode: 'smart', snapshot, settings: {}, range: '1D', activityPage: 0, charts, stockCharts, stockChartRange: '1W',
        smartCandidates: {
            candidates: [{ id: 'open-entry', kind: 'entry', symbol: 'SPCX', side: 'buy', timestamp: '2026-11-02T14:30:00Z', price: 100, reference_price: 99.5, chart_range: '1W', closed: false, evaluation: { status: 'matched', reason: 'Matches H20.' } }],
            selection: { symbol: 'SPCX', timestamp: '2026-11-03T14:30:00Z', price: 102, chart_range: '1W' },
        },
    }).html;
    const equity = renderAccountPage({
        mode: 'equity', snapshot, settings: {}, range: '1D', activityPage: 0, charts, stockCharts,
    }).html;

    assert.match(smart, /Smart account stock charts/);
    assert.match(smart, /SPCX stock price history/);
    assert.match(smart, /ANT stock price history/);
    assert.match(smart, /SPCX stock price history for 1W/);
    assert.match(smart, /data-test-selectable="true"/);
    assert.match(smart, /data-smart-candidate-kind="entry"/);
    assert.match(smart, /RESEARCH ONLY/);
    assert.match(smart, /Candidates never place orders or change live parameters/);
    assert.match(smart, /ENTRY MATCH/);
    assert.match(smart, /smart-candidate-chart-marker buy/);
    assert.match(smart, /Plan parameters: H20 20/);
    assert.match(smartWithOpenEntry, /data-smart-candidate-kind="exit"/);
    assert.match(smartWithOpenEntry, /Mark exit · SELL/);
    assert.match(smartWithOpenEntry, /Exit will pair with the open SPCX entry/);
    assert.match(smart, /data-stock-range="1D" aria-pressed="false">1D/);
    assert.match(smart, /data-stock-range="1W" aria-pressed="true">1W/);
    assert.match(smart, /data-stock-range="1M" aria-pressed="false">1M/);
    assert.match(smart, /data-stock-range="3M" aria-pressed="false">3M/);
    assert.match(smart, /data-stock-range="ALL" aria-pressed="false">ALL/);
    assert.doesNotMatch(equity, /algo-smart-stock-charts/);
});
