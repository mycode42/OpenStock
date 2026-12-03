const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const Database = require('better-sqlite3');
const { runPythonJson } = require('./io');
const { fetchSmartResearchCandidateBars } = require('./universe');
const { algoTraderRoot } = require('../../lib/paths');
const demoSmartStocks = require('../demo-smart-stocks');
const { analyzeSmartPair } = require('./smart-pair-analysis');
const { evaluateDemoCandidate } = require('./smart-demo-candidate');

const PYTHON_EVALUATOR = [
    'import json, os',
    'from smart.research_candidate import evaluate_candidate',
    'payload = json.loads(os.environ["SMART_RESEARCH_CANDIDATE_INPUT"])',
    'print(json.dumps(evaluate_candidate(payload), allow_nan=False))',
].join('\n');
const MAX_CANDIDATES = 500;
const writeQueues = new Map();

class SmartCandidateInputError extends Error {
    constructor(message, statusCode = 400) {
        super(message);
        this.statusCode = statusCode;
    }
}

function candidateKind(candidate) {
    if (candidate?.kind === 'entry' || candidate?.kind === 'exit') return candidate.kind;
    return String(candidate?.side || '').toLowerCase() === 'buy' ? 'entry' : 'exit';
}

function openEntry(candidates) {
    return candidates.filter(candidate => candidateKind(candidate) === 'entry' && candidate.closed !== true)
        .sort((left, right) => Date.parse(right.timestamp) - Date.parse(left.timestamp))[0] || null;
}

function thresholdChanges(evaluation) {
    const parameters = evaluation?.parameters || {};
    const changes = [];
    const numeric = value => value === null || value === undefined || value === '' ? NaN : Number(value);
    const drawdown = numeric(evaluation?.drawdown_pct);
    const minimum = numeric(parameters.entry_drawdown_min_pct);
    const maximum = numeric(parameters.entry_drawdown_max_pct);
    const location = numeric(evaluation?.session_location_pct);
    const locationMaximum = numeric(parameters.session_range_location_max_pct);
    const rounded = value => Math.round(value * 1000) / 1000;
    if (Number.isFinite(drawdown) && Number.isFinite(minimum) && drawdown >= 0 && drawdown < minimum) {
        changes.push({ parameter: 'entry_drawdown_min_pct', current: minimum, proposed: rounded(drawdown), unit: '%' });
    } else if (Number.isFinite(drawdown) && Number.isFinite(maximum) && drawdown > maximum) {
        changes.push({ parameter: 'entry_drawdown_max_pct', current: maximum, proposed: rounded(drawdown), unit: '%' });
    }
    if (Number.isFinite(location) && Number.isFinite(locationMaximum) && location > locationMaximum) {
        changes.push({ parameter: 'session_range_location_max_pct', current: locationMaximum, proposed: rounded(location), unit: '%' });
    }
    return changes;
}

function buildPlanProposal(entry, exit = null) {
    const buy = entry?.evaluation || {};
    const sell = exit?.evaluation || {};
    let title;
    let summary;
    let changes = [];
    let kind = 'hold';

    if (buy.reference_basis === 'available_history_high' && buy.live_eligible === false) {
        const used = Number(buy.reference_sessions_used) || 0;
        const required = Number(buy.parameters?.reference_sessions) || 20;
        const symbol = String(entry?.symbol || 'stock').toUpperCase();
        return {
            kind,
            title: 'Research comparison only',
            summary: `This ${symbol} BUY uses ${used} of ${required} available sessions. The pair can help compare its early pattern, but it cannot verify a full H20 or justify a live strategy change.`,
            changes,
            live_change: false,
            generated_at: new Date().toISOString(),
        };
    }

    if (!exit) {
        if (buy.status === 'not_matched') {
            changes = thresholdChanges(buy);
            kind = changes.length ? 'test_entry_threshold' : 'review_entry_pattern';
            title = changes.length ? 'Test an entry threshold adjustment' : 'Review this entry pattern';
            summary = changes.length
                ? `This BUY missed the active entry plan. Test the observed threshold value in research replay; this point alone does not justify a live change.`
                : `This BUY missed the active entry plan, but its recorded metrics do not identify a threshold to test.`;
        } else if (buy.status === 'matched') {
            title = 'Keep entry rules unchanged';
            summary = 'This BUY matches the current entry plan; record the paired exit before proposing a change.';
        } else {
            title = 'Wait for a verified entry check';
            summary = 'The entry check is unverified, so there is not enough evidence to propose a strategy change.';
        }
    } else if (sell.status === 'matched' && buy.status === 'not_matched') {
        changes = thresholdChanges(buy);
        kind = changes.length ? 'test_entry_threshold' : 'review_entry_pattern';
        title = changes.length ? 'Test an entry threshold adjustment' : 'Review the entry pattern';
        summary = changes.length
            ? 'The SELL matched its planned exit while the paired BUY missed. Test the observed entry threshold value in research replay; this does not change live settings.'
            : 'The SELL matched its planned exit while the paired BUY missed, but the stored entry metrics do not identify a threshold to test.';
    } else if (sell.status === 'matched' && buy.status === 'matched') {
        title = 'Keep the current plan';
        summary = 'The paired BUY and SELL both match the current Smart plan; no strategy change is suggested by this check.';
    } else if (sell.status === 'not_matched') {
        title = 'Keep exit rules unchanged';
        summary = 'The marked SELL did not reach an active Smart exit target. Keep the plan unchanged pending more outcome evidence.';
    } else {
        title = 'Wait for a verified plan check';
        summary = 'The paired plan check is unverified, so there is not enough evidence to propose a strategy change.';
    }

    const changeSummary = changes.map(change => `${change.parameter} ${change.current.toFixed(2)}% → ${change.proposed.toFixed(2)}%`).join('; ');
    return {
        kind,
        title,
        summary,
        changes,
        live_change: false,
        generated_at: new Date().toISOString(),
        ...(changeSummary ? { change_summary: changeSummary } : {}),
    };
}

function candidatePath(root, demoMode) {
    return path.join(root, 'data', ...(demoMode ? ['demo'] : []), 'smart_research_candidates.json');
}

function serialize(pathname, operation) {
    const previous = writeQueues.get(pathname) || Promise.resolve();
    const current = previous.then(operation, operation);
    const queued = current.catch(() => {});
    writeQueues.set(pathname, queued);
    return current.finally(() => {
        if (writeQueues.get(pathname) === queued) writeQueues.delete(pathname);
    });
}

async function readStore(pathname) {
    try {
        const parsed = JSON.parse(await fs.readFile(pathname, 'utf8'));
        return Array.isArray(parsed?.candidates) ? parsed.candidates : [];
    } catch (error) {
        if (error.code === 'ENOENT') return [];
        throw error;
    }
}

async function writeStore(pathname, candidates) {
    await fs.mkdir(path.dirname(pathname), { recursive: true });
    const temporaryPath = `${pathname}.${process.pid}.tmp`;
    await fs.writeFile(temporaryPath, `${JSON.stringify({ version: 1, candidates }, null, 2)}\n`, { mode: 0o600 });
    await fs.rename(temporaryPath, pathname);
}

function normalizeInput(input) {
    const symbol = String(input?.symbol || '').trim().toUpperCase();
    const requestedSide = String(input?.side || '').trim().toLowerCase();
    const kind = String(input?.kind || (requestedSide === 'buy' ? 'entry' : requestedSide === 'sell' ? 'exit' : '')).trim().toLowerCase();
    const side = kind === 'entry' ? 'buy' : kind === 'exit' ? 'sell' : '';
    const chartRange = String(input?.chart_range || '').trim().toUpperCase();
    const timestamp = new Date(input?.timestamp || '');
    const price = Number(input?.price);
    if (!['SPCX', 'ANT'].includes(symbol)) throw new SmartCandidateInputError('Candidate symbol must be SPCX or ANT');
    if (!kind) throw new SmartCandidateInputError('Candidate kind must be entry or exit');
    if (!['entry', 'exit'].includes(kind)) throw new SmartCandidateInputError('Candidate kind must be entry or exit');
    if (!['1D', '1W', '1M', '3M', 'ALL'].includes(chartRange)) throw new SmartCandidateInputError('Candidate chart range is invalid');
    if (Number.isNaN(timestamp.getTime())) throw new SmartCandidateInputError('Candidate timestamp is invalid');
    if (!Number.isFinite(price) || price <= 0 || price > 10_000_000) throw new SmartCandidateInputError('Candidate price is invalid');
    return {
        symbol,
        kind,
        side,
        chart_range: chartRange,
        timestamp: timestamp.toISOString(),
        price,
    };
}

async function evaluate(root, input, { demoMode = false } = {}) {
    if (demoMode) {
        const bars = demoSmartStocks.candidateBars(input.symbol, input.timestamp, input.chart_range);
        try {
            return await evaluateDemoCandidate(root, input, bars);
        } catch (error) {
            return {
                status: 'unverified',
                matches_signal: false,
                reason: 'Yahoo Finance demo bars could not be checked against the Smart plan.',
                detail: String(error?.message || 'research evaluator unavailable').slice(0, 160),
                parameters: null,
            };
        }
    }
    try {
        const bars = await fetchSmartResearchCandidateBars(root, input.symbol, input.timestamp);
        return await runPythonJson(root, PYTHON_EVALUATOR, {
            SMART_RESEARCH_CANDIDATE_INPUT: JSON.stringify({ ...input, ...bars }),
            SMART_STRATEGY_SETTINGS_PATH: path.join(root, 'data', 'smart', 'strategy-settings.json'),
        });
    } catch (error) {
        return {
            status: 'unverified',
            matches_signal: false,
            reason: 'Smart rule verification is unavailable because historical SIP bars could not be loaded.',
            detail: String(error?.message || 'market data unavailable').slice(0, 160),
            parameters: null,
        };
    }
}

async function checkSmartPair(root, rawPair, { demoMode = false, candidateEvaluator = evaluate } = {}) {
    const entryInput = normalizeInput({ ...rawPair?.entry, kind: 'entry' });
    const exitInput = normalizeInput({ ...rawPair?.exit, kind: 'exit' });
    if (entryInput.symbol !== exitInput.symbol) {
        throw new SmartCandidateInputError('The BUY entry and SELL exit must use the same symbol.');
    }
    if (Date.parse(exitInput.timestamp) <= Date.parse(entryInput.timestamp)) {
        throw new SmartCandidateInputError('The SELL exit must be later than the BUY entry.');
    }

    const buyEvaluation = await candidateEvaluator(root, entryInput, { demoMode });
    const evaluatedEntryPrice = Number(buyEvaluation?.evaluated_price);
    const averageEntryPrice = Number.isFinite(evaluatedEntryPrice) && evaluatedEntryPrice > 0
        ? evaluatedEntryPrice
        : entryInput.price;
    const sellEvaluation = await candidateEvaluator(root, {
        ...exitInput,
        average_entry_price: averageEntryPrice,
        partial_trim_sold: false,
    }, { demoMode });
    const entry = { ...entryInput, research_only: true, evaluation: buyEvaluation };
    const exit = { ...exitInput, research_only: true, evaluation: sellEvaluation, entry_reference_price: averageEntryPrice };
    const result = {
        id: randomUUID(),
        checked_at: new Date().toISOString(),
        research_only: true,
        entry,
        exit,
        proposal: buildPlanProposal(entry, exit),
    };
    result.execution_analysis = await analyzeSmartPair(root, result, { demoMode });
    await persistSmartPairCheck(root, result, { demoMode });
    return result;
}

async function persistSmartPairCheck(root, result, { demoMode = false } = {}) {
    const databasePath = path.join(root, 'data', ...(demoMode ? ['demo'] : []), 'algo_market.sqlite3');
    await fs.mkdir(path.dirname(databasePath), { recursive: true });
    const database = new Database(databasePath);
    const numeric = value => value === null || value === undefined || value === '' || !Number.isFinite(Number(value)) ? null : Number(value);
    const entryEvaluation = result.entry.evaluation || {};
    const exitEvaluation = result.exit.evaluation || {};
    try {
        database.pragma('busy_timeout = 20000');
        database.pragma('journal_mode = WAL');
        database.exec(`
            CREATE TABLE IF NOT EXISTS smart_research_pair_check (
                id TEXT PRIMARY KEY,
                checked_at TEXT NOT NULL,
                symbol TEXT NOT NULL,
                entry_timestamp TEXT NOT NULL,
                entry_chart_range TEXT NOT NULL,
                entry_chart_price REAL NOT NULL,
                buy_status TEXT NOT NULL,
                buy_reason TEXT NOT NULL,
                buy_drawdown_pct REAL,
                buy_session_location_pct REAL,
                exit_timestamp TEXT NOT NULL,
                exit_chart_range TEXT NOT NULL,
                exit_chart_price REAL NOT NULL,
                sell_status TEXT NOT NULL,
                sell_reason TEXT NOT NULL,
                sell_signal TEXT,
                entry_reference_price REAL NOT NULL,
                proposal_kind TEXT NOT NULL,
                proposal_json TEXT NOT NULL,
                result_json TEXT NOT NULL
            );
            CREATE INDEX IF NOT EXISTS smart_research_pair_check_lookup
                ON smart_research_pair_check (symbol, checked_at);
        `);
        database.prepare(`
            INSERT INTO smart_research_pair_check (
                id, checked_at, symbol, entry_timestamp, entry_chart_range, entry_chart_price,
                buy_status, buy_reason, buy_drawdown_pct, buy_session_location_pct,
                exit_timestamp, exit_chart_range, exit_chart_price, sell_status, sell_reason,
                sell_signal, entry_reference_price, proposal_kind, proposal_json, result_json
            ) VALUES (
                @id, @checked_at, @symbol, @entry_timestamp, @entry_chart_range, @entry_chart_price,
                @buy_status, @buy_reason, @buy_drawdown_pct, @buy_session_location_pct,
                @exit_timestamp, @exit_chart_range, @exit_chart_price, @sell_status, @sell_reason,
                @sell_signal, @entry_reference_price, @proposal_kind, @proposal_json, @result_json
            )
        `).run({
            id: result.id,
            checked_at: result.checked_at,
            symbol: result.entry.symbol,
            entry_timestamp: result.entry.timestamp,
            entry_chart_range: result.entry.chart_range,
            entry_chart_price: result.entry.price,
            buy_status: entryEvaluation.status || 'unverified',
            buy_reason: entryEvaluation.reason || '',
            buy_drawdown_pct: numeric(entryEvaluation.drawdown_pct),
            buy_session_location_pct: numeric(entryEvaluation.session_location_pct),
            exit_timestamp: result.exit.timestamp,
            exit_chart_range: result.exit.chart_range,
            exit_chart_price: result.exit.price,
            sell_status: exitEvaluation.status || 'unverified',
            sell_reason: exitEvaluation.reason || '',
            sell_signal: exitEvaluation.sell_signal || null,
            entry_reference_price: result.exit.entry_reference_price,
            proposal_kind: result.proposal.kind,
            proposal_json: JSON.stringify(result.proposal),
            result_json: JSON.stringify(result),
        });
    } finally {
        database.close();
    }
}

async function listSmartCandidates(root, { demoMode = false } = {}) {
    const pathname = candidatePath(root, demoMode);
    return (await readStore(pathname)).slice().sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at));
}

async function createSmartCandidate(root, rawInput, { demoMode = false, candidateEvaluator = evaluate } = {}) {
    const input = normalizeInput(rawInput);
    const pathname = candidatePath(root, demoMode);
    return serialize(pathname, async () => {
        const candidates = await readStore(pathname);
        const currentOpenEntry = openEntry(candidates);
        let pairedEntry = null;
        if (input.kind === 'entry' && currentOpenEntry) {
            throw new SmartCandidateInputError(`The research plan already has an open ${currentOpenEntry.symbol} entry. Mark its exit before adding another entry.`, 409);
        }
        if (input.kind === 'exit') {
            if (currentOpenEntry?.symbol !== input.symbol) {
                const reason = currentOpenEntry
                    ? `The open research cycle is ${currentOpenEntry.symbol}. Mark its exit before adding a ${input.symbol} exit.`
                    : `Mark a ${input.symbol} entry before adding an exit.`;
                throw new SmartCandidateInputError(reason, 409);
            }
            if (Date.parse(input.timestamp) < Date.parse(currentOpenEntry.timestamp)) {
                throw new SmartCandidateInputError('An exit point must be after its entry point.', 409);
            }
            pairedEntry = currentOpenEntry;
        }

        const entryReferencePrice = pairedEntry
            ? Number(pairedEntry.reference_price || pairedEntry.evaluation?.evaluated_price || pairedEntry.price)
            : null;
        const evaluation = await candidateEvaluator(root, {
            ...input,
            average_entry_price: entryReferencePrice,
            partial_trim_sold: pairedEntry?.partial_trim_sold === true,
        }, { demoMode });
        const id = randomUUID();
        const candidate = {
            id,
            ...input,
            research_only: true,
            created_at: new Date().toISOString(),
            evaluation,
        };
        if (input.kind === 'entry') {
            candidate.reference_price = Number(evaluation.evaluated_price || input.price);
            candidate.paired_exit_ids = [];
            candidate.partial_trim_sold = false;
            candidate.closed = false;
            candidate.proposal = buildPlanProposal(candidate);
        } else {
            candidate.paired_entry_id = pairedEntry.id;
            candidate.paired_entry_at = pairedEntry.timestamp;
            candidate.entry_reference_price = entryReferencePrice;
            const target = evaluation.sell_signal === 'full_exit'
                ? evaluation.sell_targets?.full_exit
                : evaluation.sell_signal === 'sideways_trim' ? evaluation.sell_targets?.sideways_trim : null;
            if (Number.isFinite(Number(target)) && entryReferencePrice > 0) {
                candidate.plan_target_price = Number(target);
                candidate.planned_return_pct = (Number(target) / entryReferencePrice - 1) * 100;
            }
            candidate.proposal = buildPlanProposal(pairedEntry, candidate);
            pairedEntry.paired_exit_ids = [...new Set([...(pairedEntry.paired_exit_ids || []), id])];
            if (evaluation.status === 'matched' && evaluation.sell_signal === 'sideways_trim') pairedEntry.partial_trim_sold = true;
            if (evaluation.status === 'matched' && evaluation.sell_signal === 'full_exit') pairedEntry.closed = true;
        }
        await writeStore(pathname, [candidate, ...candidates].slice(0, MAX_CANDIDATES));
        return candidate;
    });
}

async function deleteSmartCandidate(root, id, { demoMode = false } = {}) {
    const pathname = candidatePath(root, demoMode);
    return serialize(pathname, async () => {
        const candidates = await readStore(pathname);
        const target = candidates.find(candidate => candidate.id === id);
        if (!target) return [];
        let deletedIds = [id];
        let next = candidates.filter(candidate => candidate.id !== id);
        if (candidateKind(target) === 'entry') {
            const exits = candidates.filter(candidate => candidate.paired_entry_id === id);
            deletedIds = [...deletedIds, ...exits.map(candidate => candidate.id)];
            const cascadeIds = new Set(deletedIds);
            next = candidates.filter(candidate => !cascadeIds.has(candidate.id));
        } else if (target.paired_entry_id) {
            const entry = next.find(candidate => candidate.id === target.paired_entry_id);
            if (entry) {
                entry.paired_exit_ids = (entry.paired_exit_ids || []).filter(exitId => exitId !== id);
                const remainingExits = next.filter(candidate => candidate.paired_entry_id === entry.id);
                entry.partial_trim_sold = remainingExits.some(candidate => candidate.evaluation?.status === 'matched' && candidate.evaluation?.sell_signal === 'sideways_trim');
                entry.closed = remainingExits.some(candidate => candidate.evaluation?.status === 'matched' && candidate.evaluation?.sell_signal === 'full_exit');
            }
        }
        await writeStore(pathname, next);
        return deletedIds;
    });
}

module.exports = { normalizeInput, listSmartCandidates, createSmartCandidate, checkSmartPair, deleteSmartCandidate, buildPlanProposal, SmartCandidateInputError };
