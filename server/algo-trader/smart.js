// The Smart account payload: the standalone per-name sleeve on its own paper account.
// Read-only. It reads the Smart decision state and the Smart snapshot history; it never writes state and never calls the broker.
const fs = require('node:fs/promises');
const path = require('node:path');
const { calculateMetrics, readSnapshotHistory } = require('./equity');
const { readCoordinatorState, safeObject } = require('./io');

// Mirrors algo-trader/smart/config.py. A test keeps these in step with the Python file.
const SMART_SETTINGS = Object.freeze({
    strategy: 'smart_factor',
    universe: Object.freeze(['SPCX']),
    enter_score: 0.6,
    exit_score: 0.4,
    target_weight: 0.9,
    order_band_bps: 25,
    max_order_notional_usd: 100000,
    percentile_window: 252,
    min_percentile_observations: 40,
    min_factors_available: 2,
    factor_weights: Object.freeze({ momentum_1m: 0.3, momentum_3m: 0.3, momentum_6m: 0.2, low_volatility: 0.2, short_reversal_5d: 0.05 }),
    schedule: 'Mon-Fri 15:50 America/New_York',
});

const SETTINGS_READONLY_FIELDS = Object.freeze(Object.keys(SMART_SETTINGS));

async function readSmartState(dataDir) {
    try {
        const parsed = JSON.parse(await fs.readFile(path.join(dataDir, 'smart', 'state.json'), 'utf8'));
        return safeObject(parsed);
    } catch (error) {
        if (error.code === 'ENOENT') return null;
        throw error;
    }
}

function decisionSummary(decision) {
    const composite = Number.isFinite(decision.composite) ? decision.composite.toFixed(2) : 'n/a';
    return `score ${composite} · ${String(decision.state || 'flat').toUpperCase()}`;
}

function smartActivity(decisions) {
    const rows = [];
    for (const decision of decisions) {
        rows.push({
            kind: 'signal',
            title: `Smart signal ${decision.date || ''}`.trim(),
            at: decision.date || null,
            detail: decisionSummary(decision),
            status: decision.state || 'flat',
        });
        if (decision.order) {
            rows.push({
                kind: 'order',
                title: `Smart ${decision.order.side || 'order'} ${decision.order.qty || ''} ${SMART_SETTINGS.universe[0]}`.replace(/\s+/g, ' ').trim(),
                at: decision.date || null,
                detail: `limit ${decision.order.limit_price ?? '—'} · ${decision.submitted ? 'submitted' : 'not submitted'}`,
                status: decision.submitted ? 'submitted' : 'planned',
            });
        }
    }
    return rows.reverse();
}

function researchHistory(decisions) {
    return decisions.map(decision => ({
        date: decision.date,
        status: decision.submitted ? 'submitted' : 'decided',
        result: decisionSummary(decision),
        created_at: decision.date ? `${decision.date}T15:50:00` : null,
        composite: decision.composite ?? null,
        state: decision.state || 'flat',
        order: decision.order || null,
    })).reverse();
}

async function buildSmartPayload(root, { includeHistory = true } = {}) {
    const dataDir = path.join(root, 'data');
    const state = await readSmartState(dataDir);
    const decisions = Array.isArray(state?.decisions) ? state.decisions.filter(item => item && item.date) : [];
    const latest = decisions[decisions.length - 1] || null;
    const accountId = String(process.env.ALPACA_SMART_ACCOUNT_ID || '').trim();
    const history = accountId ? await readSnapshotHistory(dataDir, accountId, { tradingMode: 'smart' }) : [];
    const coordinatorState = await readCoordinatorState(root).catch(() => ({}));
    const marketStatus = String(coordinatorState?.market_state || '').toUpperCase();
    const marketClosed = marketStatus === 'CLOSED';
    const pauseReasons = [];
    if (!accountId) pauseReasons.push('No Smart account is configured');
    if (!latest) pauseReasons.push('No Smart decision has been recorded yet');
    if (marketClosed) pauseReasons.push('Smart market is closed');
    const currentState = String(state?.state || latest?.state || 'flat');
    return {
        account: {
            mode: 'paper',
            market_state: marketStatus || 'UNKNOWN',
            market_status: marketStatus || 'UNKNOWN',
            regime: currentState,
            volatility_state: 'not used',
            regime_engine: 'per-name score',
            last_scan_at: latest?.date ?? null,
            last_scan_status: latest ? 'ok' : 'unknown',
            entries_paused: pauseReasons.length > 0,
            entry_pause_reasons: pauseReasons,
            active_strategies: [SMART_SETTINGS.strategy],
            active_strategies_label: 'Strategy running on this account',
            universe_count: SMART_SETTINGS.universe.length,
        },
        performance: {
            history: includeHistory ? history : [],
            latest_snapshot: history.at(-1) || null,
            metrics: calculateMetrics(history),
        },
        strategy_performance: {
            status: latest ? 'ready' : 'empty',
            strategies: [{
                strategy: SMART_SETTINGS.strategy,
                latest_activity: latest?.date ?? null,
                latest_pnl_eur: null,
                latest_pnl_pct: null,
                cumulative_pnl_eur: null,
                cumulative_pnl_pct: null,
                complete: Boolean(latest),
            }],
            known_strategies: [SMART_SETTINGS.strategy],
            fx_rate: null,
        },
        activity: smartActivity(decisions),
        research: { history: researchHistory(decisions) },
        settings: { ...SMART_SETTINGS, read_only: true },
        settings_readonly_fields: [...SETTINGS_READONLY_FIELDS],
        account_type: 'smart',
    };
}

module.exports = { buildSmartPayload, SMART_SETTINGS };
