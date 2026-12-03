'use strict';

const MONTHLY_GROWTH_TARGET_PCT = 10;
const TRADING_SESSIONS_PER_MONTH = 21;
const MIN_ACTUAL_PULLBACK_PCT = 0.25;
const MIN_GROWTH_SHORTFALL_PCT = 1;
const ELAPSED_SESSION_SCENARIOS = Object.freeze([1, 2, 3, 5]);

function rounded(value, places = 4) {
    const scale = 10 ** places;
    return Math.round(value * scale) / scale;
}

function buildSmartGrowthAdjustment({ lastBuyPrice, selectedPrice, currentAddThresholdPct }) {
    if (![lastBuyPrice, selectedPrice, currentAddThresholdPct].every(value => Number.isFinite(value) && value > 0)) return null;
    const dailyGrowthFactor = (1 + MONTHLY_GROWTH_TARGET_PCT / 100) ** (1 / TRADING_SESSIONS_PER_MONTH);
    const rawPullbackPct = (lastBuyPrice - selectedPrice) / lastBuyPrice * 100;
    const currentTriggerPrice = lastBuyPrice * (1 - currentAddThresholdPct / 100);
    const actualPullbackPrice = lastBuyPrice * (1 - MIN_ACTUAL_PULLBACK_PCT / 100);
    const scenarios = ELAPSED_SESSION_SCENARIOS.map(elapsedSessions => {
        const expectedPrice = lastBuyPrice * dailyGrowthFactor ** elapsedSessions;
        const growthShortfallPct = (expectedPrice - selectedPrice) / expectedPrice * 100;
        const growthShortfallPrice = expectedPrice * (1 - MIN_GROWTH_SHORTFALL_PCT / 100);
        const candidateTriggerPrice = Math.min(actualPullbackPrice, growthShortfallPrice);
        return {
            elapsed_sessions: elapsedSessions,
            expected_price: rounded(expectedPrice, 2),
            growth_shortfall_pct: rounded(growthShortfallPct),
            growth_shortfall_trigger_price: rounded(growthShortfallPrice, 2),
            actual_pullback_floor_price: rounded(actualPullbackPrice, 2),
            candidate_trigger_price: rounded(candidateTriggerPrice, 2),
            would_qualify: selectedPrice <= actualPullbackPrice && selectedPrice <= growthShortfallPrice,
        };
    });

    return {
        research_only: true,
        assumptions: {
            monthly_growth_target_pct: MONTHLY_GROWTH_TARGET_PCT,
            trading_sessions_per_month: TRADING_SESSIONS_PER_MONTH,
            daily_growth_target_pct: rounded((dailyGrowthFactor - 1) * 100, 4),
            minimum_actual_pullback_pct: MIN_ACTUAL_PULLBACK_PCT,
            minimum_growth_shortfall_pct: MIN_GROWTH_SHORTFALL_PCT,
        },
        last_buy_price: rounded(lastBuyPrice, 2),
        selected_price: rounded(selectedPrice, 2),
        actual_pullback_pct: rounded(rawPullbackPct),
        current_rule: {
            add_drop_from_last_buy_pct: currentAddThresholdPct,
            trigger_price: rounded(currentTriggerPrice, 2),
            would_qualify: selectedPrice <= currentTriggerPrice,
        },
        scenarios,
        note: 'Research comparison only. A qualifying mark is not an order; Smart still needs a valid H20 signal and all existing execution checks.',
    };
}

module.exports = {
    MONTHLY_GROWTH_TARGET_PCT,
    TRADING_SESSIONS_PER_MONTH,
    MIN_ACTUAL_PULLBACK_PCT,
    MIN_GROWTH_SHORTFALL_PCT,
    ELAPSED_SESSION_SCENARIOS,
    buildSmartGrowthAdjustment,
};
