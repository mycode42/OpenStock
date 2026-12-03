const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');
const { createSmartCandidate, checkSmartPair, listSmartCandidates, deleteSmartCandidate } = require('../server/algo-trader/smart-candidates');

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
                entry_drawdown_max_pct: 20.456,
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
