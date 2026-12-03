'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const Database = require('better-sqlite3');
const { readSmartSettings, writeSmartSettings } = require('./smart-settings');
const { buildSmartGrowthAdjustment } = require('./smart-growth-adjustment');

const ADD_SETTING = 'min_add_drop_from_last_buy_pct';
const applyQueues = new Map();

class SmartPairApplyError extends Error {
    constructor(message, statusCode = 409) {
        super(message);
        this.statusCode = statusCode;
    }
}

function stamp(value) {
    const parsed = Date.parse(value || '');
    return Number.isFinite(parsed) ? parsed : null;
}

function dayOf(value) {
    return Number.isFinite(stamp(value)) ? new Date(value).toISOString().slice(0, 10) : null;
}

function decisionOrder(row) {
    const order = row?.order;
    if (!order || typeof order !== 'object') return null;
    return {
        at: row.bar_timestamp || row.timestamp || null,
        side: String(order.side || '').toLowerCase(),
        qty: order.qty ?? null,
        limit_price: order.limit_price ?? null,
        submitted: row.submitted === true,
        reason: row.reason || null,
    };
}

async function readDaemonState(root) {
    try {
        const value = JSON.parse(await fs.readFile(path.join(root, 'data', 'smart', 'state.json'), 'utf8'));
        return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
    } catch (error) {
        if (error.code === 'ENOENT') return null;
        return null;
    }
}

function proposedAddDrop(observedDropPct, currentPct) {
    if (!(observedDropPct >= 0.1 && observedDropPct < currentPct)) return null;
    // Step down in 0.25 percentage-point increments and leave a small margin below the marked dip.
    const rounded = Math.max(0.1, Math.floor((observedDropPct - 0.01) * 4) / 4);
    return rounded < currentPct ? rounded : null;
}

async function analyzeSmartPair(root, result, { demoMode = false } = {}) {
    if (demoMode) return { available: false, reason: 'Live Smart history is unavailable in the demo.' };
    const settings = await readSmartSettings(root);
    const state = await readDaemonState(root);
    if (!state) return { available: false, reason: 'Smart daemon history is unavailable, so the missed entry cannot be explained yet.' };

    const symbol = String(result?.entry?.symbol || '').toUpperCase();
    const entryEvaluation = result?.entry?.evaluation || {};
    const exitEvaluation = result?.exit?.evaluation || {};
    const selectedAt = entryEvaluation.evaluated_bar_at || result?.entry?.timestamp;
    const limitedHistory = entryEvaluation.reference_basis === 'available_history_high'
        && entryEvaluation.live_eligible === false;
    const selectedTime = stamp(selectedAt);
    const selectedDay = dayOf(selectedAt);
    const decisions = (Array.isArray(state.decisions) ? state.decisions : [])
        .filter(row => String(row?.symbol || '').toUpperCase() === symbol)
        .slice()
        .sort((left, right) => (stamp(left.bar_timestamp || left.timestamp) || 0) - (stamp(right.bar_timestamp || right.timestamp) || 0));
    const exactDecision = selectedTime === null ? null : decisions.find(row => stamp(row.bar_timestamp) === selectedTime) || null;
    const latestDecision = decisions.filter(row => selectedTime === null || (stamp(row.bar_timestamp || row.timestamp) || Infinity) <= selectedTime).at(-1) || null;
    const latestSymbolDecision = decisions.at(-1) || null;
    const symbolCursor = state.symbols?.[symbol]?.last_processed_bar;
    const lastProcessedAt = symbolCursor || latestSymbolDecision?.bar_timestamp || (symbol === 'SPCX' ? state.last_processed_bar : null) || null;
    const lastProcessedTime = stamp(lastProcessedAt);
    const orders = decisions.map(decisionOrder).filter(Boolean);
    const priorOrders = orders.filter(order => order.submitted && order.at && (selectedTime === null || (stamp(order.at) || Infinity) <= selectedTime));
    const priorBuy = priorOrders.filter(order => order.side === 'buy').at(-1) || null;
    const position = state.position && typeof state.position === 'object' ? state.position : null;
    const lastFlattenDay = dayOf(state.last_flatten_date);
    const positionApplies = String(position?.symbol || '').toUpperCase() === symbol
        && Number(position?.last_buy_price) > 0
        && (!position?.last_buy_date || !selectedDay || String(position.last_buy_date).slice(0, 10) <= selectedDay)
        && (!lastFlattenDay || !selectedDay || lastFlattenDay < selectedDay);
    const lastBuyPrice = positionApplies ? Number(position.last_buy_price) : null;
    const checkedPrice = Number(entryEvaluation.evaluated_price || result?.entry?.price);
    const observedDropPct = lastBuyPrice > 0 && checkedPrice > 0
        ? (lastBuyPrice - checkedPrice) / lastBuyPrice * 100
        : null;
    const daemonSubmittedBuy = exactDecision?.submitted === true
        && String(exactDecision?.order?.side || '').toLowerCase() === 'buy';
    const pendingOrder = state.pending_order && typeof state.pending_order === 'object' ? state.pending_order : null;
    const pendingAt = pendingOrder?.trade_date || pendingOrder?.created_at || pendingOrder?.timestamp;
    const pendingApplies = Boolean(pendingOrder)
        && (!pendingAt || !selectedDay || String(pendingAt).slice(0, 10) <= selectedDay);
    const bothMatched = entryEvaluation.status === 'matched' && exitEvaluation.status === 'matched';
    const settingsSnapshot = entryEvaluation.parameters || {};
    const analysis = {
        available: true,
        checked_bar_at: selectedAt || null,
        daemon: {
            exact_decision: exactDecision ? {
                at: exactDecision.timestamp || exactDecision.bar_timestamp || null,
                bar_at: exactDecision.bar_timestamp || null,
                reason: exactDecision.reason || exactDecision.note || 'No reason recorded.',
                state: exactDecision.state || null,
                submitted: exactDecision.submitted === true,
                order: decisionOrder(exactDecision),
            } : null,
            latest_decision: latestDecision ? {
                at: latestDecision.timestamp || latestDecision.bar_timestamp || null,
                bar_at: latestDecision.bar_timestamp || null,
                reason: latestDecision.reason || latestDecision.note || 'No reason recorded.',
                state: latestDecision.state || null,
            } : null,
            last_processed_bar: lastProcessedAt,
            selected_bar_scanned: Boolean(exactDecision),
            selected_bar_was_ahead_of_daemon: selectedTime !== null && lastProcessedTime !== null && selectedTime > lastProcessedTime,
        },
        order_history: priorOrders.slice(-5),
        position: positionApplies ? {
            symbol,
            last_buy_price: lastBuyPrice,
            last_buy_date: position.last_buy_date || null,
            inherited: position.inherited === true,
            partial_trim_sold: position.partial_trim_sold === true,
        } : null,
        settings: {
            reference_sessions: Number(settingsSnapshot.reference_sessions) || 20,
            entry_drawdown_min_pct: Number(settingsSnapshot.entry_drawdown_min_pct),
            entry_drawdown_max_pct: Number(settingsSnapshot.entry_drawdown_max_pct),
            session_range_location_max_pct: Number(settingsSnapshot.session_range_location_max_pct),
            add_drop_from_last_buy_pct: settings.min_add_drop_from_last_buy_pct,
        },
        observed_add_drop_pct: Number.isFinite(observedDropPct) ? Number(observedDropPct.toFixed(4)) : null,
        pending_order: pendingApplies,
        proposal: null,
        growth_adjustment: bothMatched && positionApplies && !limitedHistory
            ? buildSmartGrowthAdjustment({
                lastBuyPrice,
                selectedPrice: checkedPrice,
                currentAddThresholdPct: settings.min_add_drop_from_last_buy_pct,
            })
            : null,
        explanation: '',
    };

    if (limitedHistory) {
        const used = Number(entryEvaluation.reference_sessions_used) || 0;
        const required = Number(settingsSnapshot.reference_sessions) || 20;
        const outcome = entryEvaluation.status === 'matched' ? 'matched' : 'was compared';
        analysis.explanation = `${symbol} ${outcome} against the highest of ${used} available sessions. This is a research comparison only; Smart needs ${required} completed sessions for H20, so this pair cannot support a live setting change.`;
        return analysis;
    }

    if (daemonSubmittedBuy) {
        analysis.explanation = 'The daemon history shows a BUY order was already submitted on the checked bar.';
        return analysis;
    }
    if (entryEvaluation.status === 'matched' && positionApplies && Number.isFinite(observedDropPct) && observedDropPct > 0
        && observedDropPct < settings.min_add_drop_from_last_buy_pct) {
        const exactReason = String(exactDecision?.reason || exactDecision?.note || '').toLowerCase();
        const daemonConfirmsAddThreshold = exactDecision?.submitted !== true
            && /^position held(?:; no profit target reached)?$/.test(exactReason);
        const positionCanAdd = position?.inherited !== true;
        const evidenceAllowsProposal = analysis.daemon.selected_bar_was_ahead_of_daemon || daemonConfirmsAddThreshold;
        const proposed = bothMatched && !pendingApplies && positionCanAdd && evidenceAllowsProposal
            ? proposedAddDrop(observedDropPct, settings.min_add_drop_from_last_buy_pct)
            : null;
        const dropText = `${observedDropPct.toFixed(2)}%`;
        const ruleText = `${settings.min_add_drop_from_last_buy_pct.toFixed(2)}%`;
        const lastBuyText = `$${lastBuyPrice.toFixed(2)}`;
        analysis.explanation = `${symbol} already had an open Smart position from a ${lastBuyText} buy. This BUY pattern matches, but its price is only ${dropText} below that fill; Smart requires a ${ruleText} dip before adding.`;
        if (!positionCanAdd) analysis.explanation += ' This holding is marked as inherited, so Smart does not add to it automatically.';
        if (exactDecision) {
            analysis.explanation += ` The daemon recorded “${exactDecision.reason || exactDecision.note || 'no reason'}” for this bar${exactDecision.submitted ? ' and submitted an order' : ' without submitting an order'}.`;
            if (!daemonConfirmsAddThreshold) {
                analysis.explanation += ' That recorded reason does not confirm the add-dip rule was the only blocker, so this pair does not support changing that setting.';
            }
        } else if (analysis.daemon.selected_bar_was_ahead_of_daemon) {
            analysis.explanation += ` There is no daemon decision for this bar yet; the latest processed bar is ${lastProcessedAt}.`;
        } else {
            analysis.explanation += ' No exact daemon decision for this bar is present in the stored history.';
        }
        if (proposed !== null) {
            analysis.proposal = {
                parameter: ADD_SETTING,
                label: 'minimum dip before Smart adds',
                current: settings.min_add_drop_from_last_buy_pct,
                proposed,
                unit: '%',
                pair_check_id: result.id,
                summary: `Test a ${proposed.toFixed(2)}% add dip. That would include this ${dropText} pullback; the existing H20 signal, quote, cash, reserve, and order checks still apply.`,
            };
        }
        return analysis;
    }

    if (exactDecision) {
        analysis.explanation = `The daemon recorded “${exactDecision.reason || exactDecision.note || 'no reason'}” for this bar${exactDecision.submitted ? ' and submitted an order' : ' without submitting an order'}.`;
    } else if (analysis.daemon.selected_bar_was_ahead_of_daemon) {
        analysis.explanation = `The selected bar is later than the latest daemon bar (${lastProcessedAt}), so there is no daemon decision for this point yet.`;
    } else if (selectedTime !== null && lastProcessedTime !== null && selectedTime <= lastProcessedTime) {
        analysis.explanation = `The daemon has processed this time or later, but there is no exact decision for the selected bar. The stored history cannot confirm why Smart did not enter.`;
    } else if (!positionApplies && state.position) {
        analysis.explanation = `Smart was holding ${String(state.position.symbol || 'another symbol').toUpperCase()} at the latest recorded check. Its one-position rule would prevent a new ${symbol} entry.`;
    } else if (pendingApplies) {
        analysis.explanation = 'Smart had an unresolved order in its latest recorded state; another entry waits for that order to resolve.';
    } else if (priorBuy && !positionApplies && state.last_flatten_date) {
        analysis.explanation = `Smart last closed a position on ${state.last_flatten_date}; the daemon waits until the next session before starting that symbol again.`;
    } else {
        analysis.explanation = 'The stored daemon and order history does not show a same-bar blocker that supports a setting change.';
    }
    return analysis;
}

async function applySmartPairProposalNow(root, pairCheckId) {
    const databasePath = path.join(root, 'data', 'algo_market.sqlite3');
    let database;
    try {
        database = new Database(databasePath);
    } catch {
        throw new SmartPairApplyError('The checked pair could not be found. Check it again before applying a setting.', 404);
    }
    try {
        const row = database.prepare('SELECT result_json FROM smart_research_pair_check WHERE id = ?').get(pairCheckId);
        if (!row) throw new SmartPairApplyError('The checked pair could not be found. Check it again before applying a setting.', 404);
        const result = JSON.parse(row.result_json);
        if (result.entry?.evaluation?.status !== 'matched' || result.exit?.evaluation?.status !== 'matched') {
            throw new SmartPairApplyError('Both checks must still be green before a setting can be applied.');
        }
        database.exec(`
            CREATE TABLE IF NOT EXISTS smart_research_setting_apply (
                pair_check_id TEXT PRIMARY KEY,
                applied_at TEXT NOT NULL,
                parameter TEXT NOT NULL,
                previous_value REAL NOT NULL,
                applied_value REAL NOT NULL,
                evidence_json TEXT NOT NULL
            );
        `);
        if (database.prepare('SELECT pair_check_id FROM smart_research_setting_apply WHERE pair_check_id = ?').get(pairCheckId)) {
            throw new SmartPairApplyError('This pair has already applied its setting change. Check a fresh pair before applying another.');
        }
        const currentAnalysis = await analyzeSmartPair(root, result);
        const storedProposal = result.execution_analysis?.proposal;
        const proposal = currentAnalysis.proposal;
        if (!storedProposal || !proposal || storedProposal.parameter !== ADD_SETTING
            || proposal.parameter !== storedProposal.parameter
            || Math.abs(Number(proposal.current) - Number(storedProposal.current)) > 1e-9
            || Math.abs(Number(proposal.proposed) - Number(storedProposal.proposed)) > 1e-9) {
            throw new SmartPairApplyError('The live state or setting changed since this proposal was made. Check the pair again.');
        }

        await writeSmartSettings(root, proposal.proposed, { expectedCurrent: proposal.current });
        const appliedAt = new Date().toISOString();
        const appliedResult = {
            ...result,
            execution_analysis: {
                ...currentAnalysis,
                applied: { parameter: proposal.parameter, previous: proposal.current, value: proposal.proposed, applied_at: appliedAt },
            },
        };
        try {
            database.transaction(() => {
                database.prepare(`INSERT INTO smart_research_setting_apply (
                    pair_check_id, applied_at, parameter, previous_value, applied_value, evidence_json
                ) VALUES (?, ?, ?, ?, ?, ?)`).run(
                    pairCheckId, appliedAt, proposal.parameter, proposal.current, proposal.proposed,
                    JSON.stringify({ checked_bar_at: currentAnalysis.checked_bar_at, daemon: currentAnalysis.daemon, position: currentAnalysis.position, observed_add_drop_pct: currentAnalysis.observed_add_drop_pct }),
                );
                database.prepare('UPDATE smart_research_pair_check SET result_json = ? WHERE id = ?')
                    .run(JSON.stringify(appliedResult), pairCheckId);
            })();
        } catch (error) {
            await writeSmartSettings(root, proposal.current, { expectedCurrent: proposal.proposed }).catch(() => {});
            if (error.code === 'SQLITE_CONSTRAINT_PRIMARYKEY') {
                throw new SmartPairApplyError('This pair has already applied its setting change.');
            }
            throw error;
        }
        return appliedResult;
    } finally {
        database.close();
    }
}

async function applySmartPairProposal(root, pairCheckId) {
    const key = path.resolve(root);
    const previous = applyQueues.get(key) || Promise.resolve();
    const current = previous.then(
        () => applySmartPairProposalNow(root, pairCheckId),
        () => applySmartPairProposalNow(root, pairCheckId),
    );
    const queued = current.catch(() => {});
    applyQueues.set(key, queued);
    return current.finally(() => {
        if (applyQueues.get(key) === queued) applyQueues.delete(key);
    });
}

module.exports = { analyzeSmartPair, applySmartPairProposal, SmartPairApplyError };
