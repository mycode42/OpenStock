const test = require('node:test');
const assert = require('node:assert/strict');
const { buildSmartGrowthAdjustment } = require('../server/algo-trader/smart-growth-adjustment');

test('Smart growth adjustment compares one through five session paths without changing the live threshold', () => {
    const result = buildSmartGrowthAdjustment({
        lastBuyPrice: 137.50,
        selectedPrice: 137.11,
        currentAddThresholdPct: 2,
    });

    assert.equal(result.research_only, true);
    assert.ok(Math.abs(result.assumptions.daily_growth_target_pct - 0.4549) < 0.0001);
    assert.ok(Math.abs(result.actual_pullback_pct - 0.2836) < 0.0001);
    assert.equal(result.current_rule.would_qualify, false);
    assert.deepEqual(result.scenarios.map(row => row.elapsed_sessions), [1, 2, 3, 5]);
    assert.equal(result.scenarios[0].would_qualify, false);
    assert.ok(Math.abs(result.scenarios[1].expected_price - 138.75) < 0.02);
    assert.ok(Math.abs(result.scenarios[1].growth_shortfall_pct - 1.18) < 0.02);
    assert.equal(result.scenarios[1].would_qualify, true);
    assert.equal(result.scenarios[1].candidate_trigger_price, 137.16);
    assert.equal(result.scenarios[2].would_qualify, true);
    assert.equal(result.scenarios[3].would_qualify, true);
});

test('growth comparison is unavailable for invalid prices or thresholds', () => {
    assert.equal(buildSmartGrowthAdjustment({ lastBuyPrice: 0, selectedPrice: 10, currentAddThresholdPct: 2 }), null);
    assert.equal(buildSmartGrowthAdjustment({ lastBuyPrice: 10, selectedPrice: 9, currentAddThresholdPct: NaN }), null);
});
