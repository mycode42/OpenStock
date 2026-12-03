const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { runPythonJson } = require('./io');
const { fetchSmartResearchCandidateBars } = require('./universe');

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
        return {
            status: 'unverified',
            matches_signal: false,
            reason: 'Demo chart data is simulated; this candidate is saved for annotation only.',
            parameters: null,
        };
    }
    try {
        const bars = await fetchSmartResearchCandidateBars(root, input.symbol, input.timestamp);
        return await runPythonJson(root, PYTHON_EVALUATOR, {
            SMART_RESEARCH_CANDIDATE_INPUT: JSON.stringify({ ...input, ...bars }),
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

module.exports = { normalizeInput, listSmartCandidates, createSmartCandidate, deleteSmartCandidate, SmartCandidateInputError };
