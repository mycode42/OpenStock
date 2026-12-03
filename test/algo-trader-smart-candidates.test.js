const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createSmartCandidate, listSmartCandidates, deleteSmartCandidate } = require('../server/algo-trader/smart-candidates');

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
    assert.match(candidate.evaluation.reason, /simulated/);
    assert.deepEqual((await listSmartCandidates(root, { demoMode: true })).map(row => row.id), [candidate.id]);
    assert.deepEqual(await listSmartCandidates(root), []);
    assert.deepEqual(await deleteSmartCandidate(root, candidate.id, { demoMode: true }), [candidate.id]);
    assert.deepEqual(await listSmartCandidates(root, { demoMode: true }), []);
});

test('Smart chart candidates pair exits to the open entry and preserve the one-cycle plan', async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'openstock-smart-candidates-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const entry = await createSmartCandidate(root, {
        symbol: 'SPCX', kind: 'entry', chart_range: '1D', timestamp: '2026-11-10T14:30:00Z', price: 100,
    }, { demoMode: true });
    const exit = await createSmartCandidate(root, {
        symbol: 'SPCX', kind: 'exit', chart_range: '1D', timestamp: '2026-11-11T14:30:00Z', price: 106,
    }, { demoMode: true });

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
