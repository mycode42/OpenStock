const test = require('node:test');
const assert = require('node:assert/strict');
const { evaluateDemoCandidate } = require('../server/algo-trader/smart-demo-candidate');

function dailyBars() {
    return Array.from({ length: 20 }, (_, index) => ({
        t: new Date(Date.UTC(2026, 9, index + 1, 20)).toISOString(), h: 100, l: 95, c: 98,
    }));
}

function intradayBars({ sessionHigh = 96, sessionLow = 88, selectedHigh = 94, selectedLow = 89, close = 90 } = {}) {
    return [
        { t: '2026-11-10T14:25:00Z', h: sessionHigh, l: sessionLow, c: 91 },
        { t: '2026-11-10T14:30:00Z', h: selectedHigh, l: selectedLow, c: close },
    ];
}

test('demo BUY checks Yahoo Finance bars with the active Smart H20 and range rules', async () => {
    const result = await evaluateDemoCandidate('/tmp/openstock-demo-eval-missing', {
        symbol: 'SPCX', side: 'buy', chart_range: '1D',
        timestamp: '2026-11-10T14:30:00Z', price: 90,
    }, { daily_bars: dailyBars(), intraday_bars: intradayBars() }, new Date('2026-11-11T00:00:00Z'));

    assert.equal(result.status, 'matched');
    assert.equal(result.matches_signal, true);
    assert.equal(result.reference_high, 100);
    assert.equal(result.session_range.low, 88);
    assert.equal(result.session_range.high, 96);
    assert.equal(result.parameters.strategy_version, 'smart-pullback-research-v2');
});

test('demo SELL checks the Smart trim and full-exit targets with execution allowance', async () => {
    const result = await evaluateDemoCandidate('/tmp/openstock-demo-eval-missing', {
        symbol: 'SPCX', side: 'sell', chart_range: '1D',
        timestamp: '2026-11-10T14:30:00Z', price: 105, average_entry_price: 100,
    }, { daily_bars: dailyBars(), intraday_bars: intradayBars({ sessionHigh: 106, sessionLow: 99, selectedHigh: 106, selectedLow: 99, close: 105 }) }, new Date('2026-11-11T00:00:00Z'));

    assert.equal(result.status, 'matched');
    assert.equal(result.sell_signal, 'full_exit');
    assert.equal(result.sell_targets.full_exit, 105);
});

test('demo checks use limited Yahoo Finance history for research while keeping live H20 eligibility false', async () => {
    const result = await evaluateDemoCandidate('/tmp/openstock-demo-eval-missing', {
        symbol: 'ANT', side: 'buy', chart_range: '1D',
        timestamp: '2026-11-10T14:30:00Z', price: 90,
    }, { daily_bars: dailyBars().slice(0, 8), intraday_bars: intradayBars() }, new Date('2026-11-11T00:00:00Z'));

    assert.equal(result.status, 'matched');
    assert.equal(result.reference_sessions_available, 8);
    assert.equal(result.reference_sessions_used, 8);
    assert.equal(result.reference_basis, 'available_history_high');
    assert.equal(result.live_eligible, false);
    assert.match(result.reason, /Research comparison only/);
    assert.match(result.reason, /still requires 20 sessions for H20/);
});
