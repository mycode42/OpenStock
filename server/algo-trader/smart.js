// Read-only Smart account payload. The Python runner owns broker access and
// trading state; this module only reads its state and the Smart paper snapshots.
const fs = require('node:fs/promises');
const path = require('node:path');
const { calculateMetrics, readSnapshotHistory } = require('./equity');
const { readCoordinatorState, safeObject } = require('./io');
const { readSmartSettings } = require('./smart-settings');
const { fetchAlpacaPortfolioHistory, mergePortfolioHistory } = require('./account-history');
const replay = require('../../algo-trader/smart/research/position_replay.json');

const SMART_SETTINGS = Object.freeze({
    strategy: 'smart',
    universe: Object.freeze(['SPCX', 'ANT']),
    bar_timeframe: '5Min',
    reference_high: 'highest high of the previous 20 completed sessions',
    entry_drawdown_min_pct: 100 * (1 - 125 / 134),
    entry_drawdown_max_pct: 26.61,
    confidence_anchor_1_price: 125,
    confidence_anchor_1_pct: 0.5,
    confidence_anchor_2_price: 110,
    confidence_anchor_2_pct: 1,
    minimum_cycle_deployment_pct: 30,
    maximum_cycle_deployment_pct: 90,
    cash_reserve_pct: 10,
    cash_reserve_proxy_symbol: 'SGOV',
    cash_reserve_max_proxy_pct: 85,
    cash_reserve_min_trade_value_usd: 500,
    session_range_location_max_pct: 50,
    add_wait_sessions: 0,
    add_drop_from_last_buy_pct: 2,
    sideways_trim_profit_pct: 1,
    sideways_trim_fraction_pct: 20,
    full_exit_profit_pct: 5,
    post_win_size_throttle: false,
    factor_tilt: 'Non-vetoing size tilt of up to 10% at intermediate confidence',
    max_order_notional_usd: 100000,
    adverse_limit_allowance_bps: 25,
    max_quote_spread_pct: 1,
    market_hours: '04:00–20:00 America/New_York, weekdays; premarket, regular, and after-hours',
    schedule: 'Every minute in eligible U.S. sessions; entries once per completed 5-minute bar',
    execution: 'Day limit orders with extended-hours eligibility; isolated Alpaca paper account',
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
    const state = String(decision.state || 'flat').toUpperCase();
    const entry = decision.entry
        ? ` · ${Number(decision.entry.drawdown_pct).toFixed(1)}% below H20 · ${Number(decision.entry.target_deployment_pct).toFixed(1)}% cycle target`
        : '';
    return `${decision.reason || 'Smart signal'}${entry} · factor ${composite} · ${state}`;
}

function smartActivity(decisions) {
    const rows = [];
    for (const decision of decisions) {
        const at = decision.timestamp || decision.date || null;
        rows.push({
            kind: 'signal',
            title: `Smart ${decision.symbol || ''} ${decision.reason || 'scan'} ${decision.date || ''}`.replace(/\s+/g, ' ').trim(),
            at,
            detail: decisionSummary(decision),
            status: decision.state || 'flat',
        });
        if (decision.order) {
            // Keep order history intact, but omit the redundant SGOV sweeps
            // from Dec 4 only. Later SGOV and all SPCX orders remain visible.
            const orderSymbol = String(decision.order.symbol || decision.symbol || '').trim().toUpperCase();
            const orderDate = String(decision.date || at || '').slice(0, 10);
            if (orderSymbol === SMART_SETTINGS.cash_reserve_proxy_symbol && orderDate === '2026-12-04') continue;
            rows.push({
                kind: 'order',
                side: String(decision.order.side || '').toLowerCase(),
                title: `Smart ${decision.order.side || 'order'} ${decision.order.qty || ''} ${decision.order.symbol || decision.symbol || SMART_SETTINGS.universe[0]}`.replace(/\s+/g, ' ').trim(),
                at,
                detail: `limit ${decision.order.limit_price ?? '—'} · ${decision.submitted ? 'submitted to paper' : 'planned'}`,
                status: decision.submitted ? 'submitted' : 'planned',
            });
        }
    }
    return rows.reverse();
}

function accountPositions(state) {
    if (!Array.isArray(state?.positions)) return [];
    return state.positions.flatMap(row => {
        if (!row || typeof row !== 'object' || Array.isArray(row)) return [];
        const symbol = String(row.symbol || '').trim().toUpperCase();
        const qty = Number(row.qty);
        if (!symbol || !Number.isFinite(qty) || qty === 0) return [];
        const position = { symbol, qty };
        for (const field of ['avg_entry_price', 'current_price', 'market_value', 'unrealized_pl', 'unrealized_plpc']) {
            const value = Number(row[field]);
            if (row[field] !== null && row[field] !== undefined && Number.isFinite(value)) position[field] = value;
        }
        return [position];
    });
}

function researchHistory(decisions) {
    return decisions.map(decision => ({
        date: decision.timestamp || decision.date,
        symbol: decision.symbol || null,
        status: decision.submitted ? 'submitted' : 'decided',
        result: decisionSummary(decision),
        created_at: decision.timestamp || null,
        composite: decision.composite ?? null,
        state: decision.state || 'flat',
        reason: decision.reason || null,
        entry: decision.entry || null,
        bar_timestamp: decision.bar_timestamp || null,
        order: decision.order || null,
    })).reverse();
}

async function buildSmartPayload(root, { includeHistory = true, env = process.env, fetchImpl = fetch } = {}) {
    const dataDir = path.join(root, 'data');
    const state = await readSmartState(dataDir);
    const liveSettings = await readSmartSettings(root);
    const decisions = Array.isArray(state?.decisions) ? state.decisions.filter(item => item && item.date) : [];
    const latest = decisions[decisions.length - 1] || null;
    const accountId = String(env.ALPACA_SMART_ACCOUNT_ID || '').trim();
    const snapshots = accountId ? await readSnapshotHistory(dataDir, accountId, { tradingMode: 'smart' }) : [];
    const providerHistory = await fetchAlpacaPortfolioHistory('smart', env, { fetchImpl });
    const history = mergePortfolioHistory(providerHistory, snapshots);
    const coordinatorState = await readCoordinatorState(root).catch(() => ({}));
    const coordinatorMarketStatus = String(coordinatorState?.market_state || '').toUpperCase();
    const scanTime = Date.parse(state?.last_run_at || '');
    const scanIsFresh = Number.isFinite(scanTime) && Date.now() - scanTime >= 0 && Date.now() - scanTime < 120_000;
    const stateMarketStatus = scanIsFresh
        ? String(state?.session_phase || (state?.market_open === true ? 'REGULAR' : 'CLOSED')).toUpperCase()
        : '';
    const marketStatus = stateMarketStatus || coordinatorMarketStatus || (state?.market_open === true ? 'REGULAR' : 'CLOSED');
    const marketClosed = marketStatus === 'CLOSED';
    const pauseReasons = [];
    const missingCredentials = ['ALPACA_SMART_API_KEY', 'ALPACA_SMART_API_SECRET', 'ALPACA_SMART_ACCOUNT_ID']
        .filter(name => !String(env[name] || '').trim());
    if (missingCredentials.length) pauseReasons.push(`Add ${missingCredentials.join(', ')} to .env to connect the Smart paper account`);
    if (!latest) pauseReasons.push('Waiting for the first completed Smart 5-minute scan');
    if (marketClosed) pauseReasons.push('Smart extended-hours session is closed');
    const activeSymbol = state?.position?.symbol || (state?.position ? SMART_SETTINGS.universe[0] : null);
    const currentState = String(activeSymbol ? 'long' : latest?.state || 'flat');
    return {
        account: {
            mode: 'paper',
            market_state: marketStatus || 'UNKNOWN',
            market_status: marketStatus || 'UNKNOWN',
            session_phase: state?.session_phase || null,
            regime: currentState,
            symbol_states: Object.fromEntries(SMART_SETTINGS.universe.map(symbol => [
                symbol,
                activeSymbol === symbol ? 'long' : 'flat',
            ])),
            volatility_state: 'not used',
            regime_engine: 'H20 pullback',
            last_scan_at: state?.last_run_at || latest?.timestamp || latest?.date || null,
            last_scan_status: state?.last_run_at ? 'ok' : 'unknown',
            entries_paused: pauseReasons.length > 0,
            entry_pause_reasons: pauseReasons,
            active_strategies: [SMART_SETTINGS.strategy],
            active_strategies_label: 'SPCX + ANT pullback candidate',
            universe_count: SMART_SETTINGS.universe.length,
        },
        positions: accountPositions(state),
        positions_as_of: typeof state?.positions_as_of === 'string' ? state.positions_as_of : null,
        performance: {
            history: includeHistory ? history : [],
            latest_snapshot: history.at(-1) || null,
            metrics: calculateMetrics(history),
        },
        strategy_performance: {
            status: latest ? 'ready' : 'empty',
            strategies: [{
                strategy: SMART_SETTINGS.strategy,
                latest_activity: latest?.timestamp || latest?.date || null,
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
        research: { history: researchHistory(decisions.slice(-400)) },
        strategy_research: replay,
        settings: { ...SMART_SETTINGS, add_drop_from_last_buy_pct: liveSettings.min_add_drop_from_last_buy_pct, read_only: true },
        settings_readonly_fields: [...SETTINGS_READONLY_FIELDS],
        account_type: 'smart',
    };
}

module.exports = { buildSmartPayload, SMART_SETTINGS, SMART_REPLAY: replay };
