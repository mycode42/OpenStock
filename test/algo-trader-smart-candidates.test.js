const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');
const { createSmartCandidate, checkSmartPair, listSmartCandidates, deleteSmartCandidate } = require('../server/algo-trader/smart-candidates');
const { applySmartPairProposal } = require('../server/algo-trader/smart-pair-analysis');
const { readSmartSettings } = require('../server/algo-trader/smart-settings');
const demoSmartStocks = require('../server/demo-smart-stocks');

test('Smart chart candidates are saved as research-only records in demo storage', async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'openstock-smart-candidates-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const candidate = await createSmartCandidate(root, {
        symbol: 'ANT',
        kind: 'entry',
        chart_range: '1W',
        timestamp: '2026-11-10T14:30:00Z',
        price: 12.34,
    }, { demoMode: true });

    assert.equal(candidate.research_only, true);
    assert.equal(candidate.kind, 'entry');
    assert.equal(candidate.side, 'buy');
    assert.equal(candidate.evaluation.status, 'unverified');
    assert.match(candidate.evaluation.reason, /No completed Smart 5-minute bar/);
    assert.deepEqual((await listSmartCandidates(root, { demoMode: true })).map(row => row.id), [candidate.id]);
    assert.deepEqual(await listSmartCandidates(root), []);
    assert.deepEqual(await deleteSmartCandidate(root, candidate.id, { demoMode: true }), [candidate.id]);
    assert.deepEqual(await listSmartCandidates(root, { demoMode: true }), []);
});

test('demo chart checks use Yahoo Finance bars and the active Smart settings', async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'openstock-smart-candidates-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const liveSettingsPath = path.join(root, 'data', 'smart', 'strategy-settings.json');
    const demoSettingsPath = path.join(root, 'data', 'demo', 'smart', 'strategy-settings.json');
    await fs.mkdir(path.dirname(liveSettingsPath), { recursive: true });
    await fs.mkdir(path.dirname(demoSettingsPath), { recursive: true });
    await fs.writeFile(liveSettingsPath, JSON.stringify({ version: 1, min_add_drop_from_last_buy_pct: 1.25 }));
    await fs.writeFile(demoSettingsPath, JSON.stringify({ version: 0, min_add_drop_from_last_buy_pct: 99 }));

    const candidate = await createSmartCandidate(root, {
        symbol: 'SPCX', kind: 'entry', chart_range: '1D',
        timestamp: '2026-12-02T20:55:00Z', price: 139.88,
    }, { demoMode: true });

    assert.equal(candidate.evaluation.status, 'not_matched');
    assert.match(candidate.evaluation.reason, /active band/);
    assert.equal(candidate.evaluation.parameters.add_drop_from_last_buy_pct, 1.25);
    assert.doesNotMatch(candidate.evaluation.reason, /Yahoo Finance demo bars could not be checked/);
});

test('demo pair checks evaluate real Yahoo Finance BUY and SELL chart points without Python', async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'openstock-smart-candidates-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));

    const result = await checkSmartPair(root, {
        entry: { symbol: 'SPCX', chart_range: '1D', timestamp: '2026-12-02T14:30:00Z', price: 136.9 },
        exit: { symbol: 'SPCX', chart_range: '1D', timestamp: '2026-12-02T20:55:00Z', price: 139.88 },
    }, { demoMode: true });

    assert.notEqual(result.entry.evaluation.status, 'unverified');
    assert.notEqual(result.exit.evaluation.status, 'unverified');
    assert.ok(result.entry.evaluation.evaluated_bar_at);
    assert.ok(result.exit.evaluation.evaluated_bar_at);
    assert.equal(result.entry.evaluation.parameters.strategy_version, 'smart-pullback-research-v2');
    assert.equal(result.execution_analysis.available, false);
});

test('3M demo pairs use daily Yahoo Finance candles across the available SPCX and ANT histories', async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'openstock-smart-candidates-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const asOf = new Date('2026-12-03T23:00:00Z');

    for (const symbol of ['SPCX', 'ANT']) {
        const history = demoSmartStocks.history(symbol, '1y', asOf);
        assert.ok(history.points.length >= 2);
        const allRangeBars = demoSmartStocks.candidateBars(symbol, history.points.at(-1).recorded_at, 'ALL');
        assert.equal(allRangeBars.evaluation_resolution, '1D');
        assert.ok(allRangeBars.intraday_bars.length > 0);
        const entryPoint = symbol === 'SPCX'
            ? history.points.find(point => point.recorded_at.startsWith('2026-09-09T'))
            : history.points.at(-2);
        const exitPoint = symbol === 'SPCX'
            ? history.points.find(point => point.recorded_at.startsWith('2026-09-10T'))
            : history.points.at(-1);
        assert.ok(entryPoint && exitPoint);

        const result = await checkSmartPair(root, {
            entry: { symbol, chart_range: '3M', timestamp: entryPoint.recorded_at, price: entryPoint.price },
            exit: { symbol, chart_range: '3M', timestamp: exitPoint.recorded_at, price: exitPoint.price },
        }, { demoMode: true });

        assert.equal(result.entry.evaluation.data_resolution, '1D');
        assert.equal(result.exit.evaluation.data_resolution, '1D');
        assert.doesNotMatch(result.entry.evaluation.reason, /No completed Smart 5-minute bar/);
        assert.doesNotMatch(result.exit.evaluation.reason, /No completed Smart 5-minute bar/);
        assert.notEqual(result.entry.evaluation.status, 'unverified');
        if (symbol === 'ANT') {
            assert.equal(result.entry.evaluation.reference_basis, 'available_history_high');
            assert.equal(result.entry.evaluation.live_eligible, false);
            assert.ok(result.entry.evaluation.reference_sessions_available < 20);
            assert.match(result.entry.evaluation.reason, /Research comparison uses/);
        }
    }
});

test('Smart chart candidates pair exits to the open entry and preserve the one-cycle plan', async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'openstock-smart-candidates-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const candidateEvaluator = async (_root, input) => ({
        status: 'not_matched', evaluated_price: input.kind === 'entry' ? 100 : 101,
        reason: 'Test evaluator.',
    });
    const entry = await createSmartCandidate(root, {
        symbol: 'SPCX', kind: 'entry', chart_range: '1D', timestamp: '2026-11-10T14:30:00Z', price: 100,
    }, { demoMode: true, candidateEvaluator });
    const exit = await createSmartCandidate(root, {
        symbol: 'SPCX', kind: 'exit', chart_range: '1D', timestamp: '2026-11-11T14:30:00Z', price: 106,
    }, { demoMode: true, candidateEvaluator });

    assert.equal(entry.side, 'buy');
    assert.equal(exit.side, 'sell');
    assert.equal(exit.paired_entry_id, entry.id);
    assert.equal(exit.entry_reference_price, 100);
    assert.deepEqual((await listSmartCandidates(root, { demoMode: true })).map(row => row.kind), ['exit', 'entry']);
    await assert.rejects(createSmartCandidate(root, {
        symbol: 'ANT', kind: 'entry', chart_range: '1D', timestamp: '2026-11-12T14:30:00Z', price: 10,
    }, { demoMode: true }), error => error.statusCode === 409);

    const deleted = await deleteSmartCandidate(root, entry.id, { demoMode: true });
    assert.deepEqual(new Set(deleted), new Set([entry.id, exit.id]));
    assert.deepEqual(await listSmartCandidates(root, { demoMode: true }), []);
});

test('Smart research plan keeps an entry open after a trim and closes it after a full exit', async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'openstock-smart-candidates-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const candidateEvaluator = async (_root, input) => {
        if (input.kind === 'entry') return { status: 'matched', evaluated_price: 100, reason: 'Entry matched.' };
        if (input.partial_trim_sold) return {
            status: 'matched', sell_signal: 'full_exit', evaluated_price: 105,
            sell_targets: { sideways_trim: 101, full_exit: 105 }, reason: 'Full exit matched.',
        };
        return {
            status: 'matched', sell_signal: 'sideways_trim', evaluated_price: 101,
            sell_targets: { sideways_trim: 101, full_exit: 105 }, reason: 'Trim matched.',
        };
    };
    const entry = await createSmartCandidate(root, {
        symbol: 'SPCX', kind: 'entry', chart_range: '1D', timestamp: '2026-11-10T14:30:00Z', price: 100,
    }, { demoMode: true, candidateEvaluator });
    const trim = await createSmartCandidate(root, {
        symbol: 'SPCX', kind: 'exit', chart_range: '1D', timestamp: '2026-11-11T14:30:00Z', price: 101,
    }, { demoMode: true, candidateEvaluator });
    assert.equal(trim.evaluation.sell_signal, 'sideways_trim');
    assert.ok(Math.abs(trim.planned_return_pct - 1) < 1e-9);
    let storedEntry = (await listSmartCandidates(root, { demoMode: true })).find(row => row.id === entry.id);
    assert.equal(storedEntry.partial_trim_sold, true);
    assert.equal(storedEntry.closed, false);

    const fullExit = await createSmartCandidate(root, {
        symbol: 'SPCX', kind: 'exit', chart_range: '1D', timestamp: '2026-11-12T14:30:00Z', price: 105,
    }, { demoMode: true, candidateEvaluator });
    assert.equal(fullExit.evaluation.sell_signal, 'full_exit');
    assert.ok(Math.abs(fullExit.planned_return_pct - 5) < 1e-9);
    storedEntry = (await listSmartCandidates(root, { demoMode: true })).find(row => row.id === entry.id);
    assert.equal(storedEntry.closed, true);
});

test('a matched SELL proposes a research threshold test when its paired BUY missed', async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'openstock-smart-candidates-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const candidateEvaluator = async (_root, input) => input.kind === 'entry'
        ? {
            status: 'not_matched',
            drawdown_pct: 5.1,
            session_location_pct: 40,
            reason: 'Price is 5.10% below H20; the active band starts at 6.72%.',
            parameters: {
                entry_drawdown_min_pct: 6.716,
                entry_drawdown_max_pct: 26.61,
                session_range_location_max_pct: 50,
            },
        }
        : {
            status: 'matched', sell_signal: 'full_exit',
            sell_targets: { sideways_trim: 101, full_exit: 105 },
            reason: 'The marked SELL reached the full exit target.',
        };

    const entry = await createSmartCandidate(root, {
        symbol: 'SPCX', kind: 'entry', chart_range: '1D', timestamp: '2026-11-10T14:30:00Z', price: 100,
    }, { demoMode: true, candidateEvaluator });
    const exit = await createSmartCandidate(root, {
        symbol: 'SPCX', kind: 'exit', chart_range: '1D', timestamp: '2026-11-11T14:30:00Z', price: 105,
    }, { demoMode: true, candidateEvaluator });

    assert.equal(exit.proposal.live_change, false);
    assert.equal(exit.proposal.kind, 'test_entry_threshold');
    assert.match(exit.proposal.summary, /SELL matched its planned exit while the paired BUY missed/);
    assert.deepEqual(exit.proposal.changes, [{
        parameter: 'entry_drawdown_min_pct', current: 6.716, proposed: 5.1, unit: '%',
    }]);
    assert.equal(entry.evaluation.status, 'not_matched');
});

test('Smart pair checks evaluate BUY and SELL and store the result outside candidate history', async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'openstock-smart-candidates-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const seenInputs = [];
    const candidateEvaluator = async (_root, input) => {
        seenInputs.push(input);
        return input.kind === 'entry'
            ? { status: 'not_matched', evaluated_price: 99.5, drawdown_pct: 5.1, reason: 'Entry missed H20.' }
            : { status: 'matched', reason: 'Exit matched the full target.', sell_signal: 'full_exit' };
    };
    const result = await checkSmartPair(root, {
        entry: { symbol: 'SPCX', chart_range: '1D', timestamp: '2026-11-10T14:30:00Z', price: 100 },
        exit: { symbol: 'SPCX', chart_range: '1W', timestamp: '2026-11-11T14:30:00Z', price: 105 },
    }, { candidateEvaluator });

    assert.equal(result.research_only, true);
    assert.equal(result.entry.evaluation.status, 'not_matched');
    assert.equal(result.exit.evaluation.status, 'matched');
    assert.equal(result.execution_analysis.available, false);
    assert.equal(result.exit.entry_reference_price, 99.5);
    assert.equal(seenInputs[1].average_entry_price, 99.5);
    assert.equal(result.proposal.live_change, false);
    assert.deepEqual(await listSmartCandidates(root), []);
    const database = new Database(path.join(root, 'data', 'algo_market.sqlite3'), { readonly: true });
    try {
        const stored = database.prepare('SELECT * FROM smart_research_pair_check WHERE id = ?').get(result.id);
        assert.equal(stored.symbol, 'SPCX');
        assert.equal(stored.buy_status, 'not_matched');
        assert.equal(stored.sell_status, 'matched');
        assert.equal(stored.buy_drawdown_pct, 5.1);
        assert.equal(JSON.parse(stored.result_json).id, result.id);
    } finally {
        database.close();
    }
    await assert.rejects(checkSmartPair(root, {
        entry: { symbol: 'SPCX', chart_range: '1D', timestamp: '2026-11-10T14:30:00Z', price: 100 },
        exit: { symbol: 'ANT', chart_range: '1D', timestamp: '2026-11-11T14:30:00Z', price: 10 },
    }, { candidateEvaluator }), error => error.statusCode === 400);
});

test('a green pair compares with Smart daemon history and can apply its supported add threshold', async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'openstock-smart-candidates-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const smartData = path.join(root, 'data', 'smart');
    await fs.mkdir(smartData, { recursive: true });
    await fs.writeFile(path.join(smartData, 'state.json'), JSON.stringify({
        last_processed_bar: '2026-12-03T17:15:00Z',
        position: { symbol: 'SPCX', last_buy_price: 137.5, last_buy_date: '2026-12-01', partial_trim_sold: true },
        decisions: [
            {
                symbol: 'SPCX', timestamp: '2026-12-01T19:05:00Z', bar_timestamp: '2026-12-01T19:00:00Z',
                reason: 'h20_pullback_entry', submitted: true,
                order: { side: 'buy', qty: 224, limit_price: 137.5 },
            },
            {
                symbol: 'SPCX', timestamp: '2026-12-03T17:16:00Z', bar_timestamp: '2026-12-03T17:15:00Z',
                reason: 'position held; no profit target reached', submitted: false,
            },
        ],
    }));
    const candidateEvaluator = async (_root, input) => input.kind === 'entry'
        ? {
            status: 'matched', evaluated_bar_at: '2026-12-03T19:50:00Z', evaluated_price: 137.11,
            reason: 'Matches the active H20 pullback band and lower-half session-range rule.',
            parameters: {
                reference_sessions: 20, entry_drawdown_min_pct: 6.72,
                entry_drawdown_max_pct: 26.61, session_range_location_max_pct: 50,
            },
        }
        : {
            status: 'matched', sell_signal: 'sideways_trim', evaluated_price: 140.66,
            sell_targets: { sideways_trim: 138.48, full_exit: 144.0 },
            reason: 'Selected bar reaches the active 20% trim target.',
        };
    const result = await checkSmartPair(root, {
        entry: { symbol: 'SPCX', chart_range: '1D', timestamp: '2026-12-03T19:50:00Z', price: 137.11 },
        exit: { symbol: 'SPCX', chart_range: '1D', timestamp: '2026-12-03T23:05:00Z', price: 140.66 },
    }, { candidateEvaluator });

    assert.equal(result.entry.evaluation.status, 'matched');
    assert.equal(result.exit.evaluation.status, 'matched');
    assert.equal(result.execution_analysis.daemon.selected_bar_scanned, false);
    assert.equal(result.execution_analysis.daemon.selected_bar_was_ahead_of_daemon, true);
    assert.equal(result.execution_analysis.position.last_buy_price, 137.5);
    assert.equal(result.execution_analysis.order_history.at(-1).side, 'buy');
    assert.equal(result.execution_analysis.growth_adjustment.research_only, true);
    assert.deepEqual(result.execution_analysis.growth_adjustment.scenarios.map(row => row.elapsed_sessions), [1, 2, 3, 5]);
    assert.equal(result.execution_analysis.growth_adjustment.scenarios[0].would_qualify, false);
    assert.equal(result.execution_analysis.growth_adjustment.scenarios[1].would_qualify, true);
    assert.match(result.execution_analysis.explanation, /requires a 2\.00% dip/);
    assert.match(result.execution_analysis.explanation, /no daemon decision for this bar yet/);
    assert.equal(result.execution_analysis.proposal.current, 2);
    assert.equal(result.execution_analysis.proposal.proposed, 0.25);

    const applied = await applySmartPairProposal(root, result.id);
    assert.equal(applied.execution_analysis.applied.parameter, 'min_add_drop_from_last_buy_pct');
    assert.equal(applied.execution_analysis.applied.previous, 2);
    assert.equal(applied.execution_analysis.applied.value, 0.25);
    assert.ok(Number.isFinite(Date.parse(applied.execution_analysis.applied.applied_at)));
    assert.equal((await readSmartSettings(root)).min_add_drop_from_last_buy_pct, 0.25);
    const database = new Database(path.join(root, 'data', 'algo_market.sqlite3'), { readonly: true });
    try {
        const audit = database.prepare('SELECT pair_check_id, previous_value, applied_value FROM smart_research_setting_apply').get();
        assert.equal(audit.pair_check_id, result.id);
        assert.equal(audit.previous_value, 2);
        assert.equal(audit.applied_value, 0.25);
        assert.equal(JSON.parse(database.prepare('SELECT result_json FROM smart_research_pair_check WHERE id = ?').get(result.id).result_json).execution_analysis.applied.value, 0.25);
    } finally {
        database.close();
    }
    await assert.rejects(applySmartPairProposal(root, result.id), error => error.statusCode === 409);
});

test('a partial-history research match cannot propose or apply a live setting change', async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'openstock-smart-candidates-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const smartData = path.join(root, 'data', 'smart');
    await fs.mkdir(smartData, { recursive: true });
    await fs.writeFile(path.join(smartData, 'state.json'), JSON.stringify({
        last_processed_bar: '2026-12-03T17:15:00Z',
        position: { symbol: 'ANT', last_buy_price: 10.5, last_buy_date: '2026-12-01' },
        decisions: [],
    }));
    const candidateEvaluator = async (_root, input) => input.kind === 'entry'
        ? {
            status: 'matched', evaluated_bar_at: '2026-12-03T19:50:00Z', evaluated_price: 10.4,
            reference_basis: 'available_history_high', reference_sessions_used: 8,
            reference_sessions_available: 8, live_eligible: false,
            reason: 'Research comparison only.',
            parameters: { reference_sessions: 20, entry_drawdown_min_pct: 6.72, entry_drawdown_max_pct: 26.61, session_range_location_max_pct: 50 },
        }
        : { status: 'matched', sell_signal: 'sideways_trim', evaluated_price: 10.8 };
    const result = await checkSmartPair(root, {
        entry: { symbol: 'ANT', chart_range: '1D', timestamp: '2026-12-03T19:50:00Z', price: 10.4 },
        exit: { symbol: 'ANT', chart_range: '1D', timestamp: '2026-12-03T23:05:00Z', price: 10.8 },
    }, { candidateEvaluator });

    assert.equal(result.entry.evaluation.status, 'matched');
    assert.equal(result.exit.evaluation.status, 'matched');
    assert.equal(result.proposal.title, 'Research comparison only');
    assert.match(result.proposal.summary, /ANT BUY uses 8 of 20 available sessions/);
    assert.equal(result.execution_analysis.growth_adjustment, null);
    assert.equal(result.execution_analysis.proposal, null);
    assert.match(result.execution_analysis.explanation, /8 available sessions/);
    assert.match(result.execution_analysis.explanation, /cannot support a live setting change/);
    await assert.rejects(applySmartPairProposal(root, result.id), error => error.statusCode === 409);
});

test('a different exact daemon blocker prevents an add threshold proposal', async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'openstock-smart-candidates-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    await fs.mkdir(path.join(root, 'data', 'smart'), { recursive: true });
    await fs.writeFile(path.join(root, 'data', 'smart', 'state.json'), JSON.stringify({
        last_processed_bar: '2026-12-03T19:50:00Z',
        position: { symbol: 'SPCX', last_buy_price: 137.5, last_buy_date: '2026-12-01' },
        decisions: [{
            symbol: 'SPCX', timestamp: '2026-12-03T19:51:00Z', bar_timestamp: '2026-12-03T19:50:00Z',
            reason: 'an earlier Smart universe order is still open', submitted: false,
        }],
    }));
    const candidateEvaluator = async (_root, input) => input.kind === 'entry'
        ? { status: 'matched', evaluated_bar_at: '2026-12-03T19:50:00Z', evaluated_price: 137.11 }
        : { status: 'matched', sell_signal: 'sideways_trim', evaluated_price: 140.66 };
    const result = await checkSmartPair(root, {
        entry: { symbol: 'SPCX', chart_range: '1D', timestamp: '2026-12-03T19:50:00Z', price: 137.11 },
        exit: { symbol: 'SPCX', chart_range: '1D', timestamp: '2026-12-03T23:05:00Z', price: 140.66 },
    }, { candidateEvaluator });

    assert.equal(result.execution_analysis.daemon.selected_bar_scanned, true);
    assert.equal(result.execution_analysis.proposal, null);
    assert.match(result.execution_analysis.explanation, /does not confirm the add-dip rule was the only blocker/);
});

test('Smart chart candidate input is restricted to the fixed universe and entry/exit kinds', async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'openstock-smart-candidates-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));

    await assert.rejects(createSmartCandidate(root, {
        symbol: 'SPY', kind: 'entry', chart_range: '1D', timestamp: '2026-11-10T14:30:00Z', price: 100,
    }, { demoMode: true }), /SPCX or ANT/);
    await assert.rejects(createSmartCandidate(root, {
        symbol: 'SPCX', kind: 'market', chart_range: '1D', timestamp: '2026-11-10T14:30:00Z', price: 100,
    }, { demoMode: true }), /kind must be entry or exit/);
});
