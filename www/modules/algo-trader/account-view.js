import { escapeHtml } from '../escape.js';
import { shimmerLine } from '../skeletons.js?shimmer=1';
import { money, signedMoney, signedPercent, dateTime, timeOnly, classForReturn, statusClass, activityIcon } from './format.js';
import { RANGES, localTimeZone, renderChart, renderStockChart, sparklinePath, stockChartPoints } from './equity-chart.js?life-pl=1&sparkline-1d=1&smart-stocks=3&smart-research=2&candidate-markers=2';
import { renderStrategyPerformance } from './strategies.js';

const ACTIVITY_PAGE_SIZE = 10;

export function renderAccountSwitch({ active, ariaLabel, attribute, options }) {
    return `<div class="algo-account-switch algo-title-account-switch" role="group" aria-label="${ariaLabel}">${options.map(([mode, label]) => `<button type="button" ${attribute}="${mode}" class="${active === mode ? 'active' : ''}" aria-pressed="${active === mode}">${label}</button>`).join('')}</div>`;
}

function renderAccountModeSwitch(active) {
    return renderAccountSwitch({ active, ariaLabel: 'Algo Trader paper account', attribute: 'data-account-mode', options: [['equity', 'Equity Account'], ['smart', 'Smart Account'], ['momentum', 'Momentum Account']] });
}

export function renderAccountLoading({ mode, loading, error }) {
    const isSmart = mode === 'smart';
    const label = isSmart ? 'Smart' : mode === 'momentum' ? 'Momentum' : 'Equity';
    if (error) return `<main class="algo-page"><header class="algo-page-header"><div><div class="algo-breadcrumb">SYSTEMS <span>/</span> STRATEGY MONITOR</div><h1>Algo trader</h1>${renderAccountModeSwitch(mode)}</div></header><section class="card algo-connection-card"><strong>${escapeHtml(label)} account unavailable</strong><p>${escapeHtml(error)}</p><button type="button" class="btn btn-secondary" data-action="retry">Retry connection</button></section></main>`;
    const stats = Array.from({ length: 5 }, () => `<div class="algo-loading-stat">${shimmerLine('algo-loading-label')}${shimmerLine('algo-loading-value')}</div>`).join('');
    const rows = Array.from({ length: 5 }, () => `<div class="algo-loading-row">${shimmerLine()}${shimmerLine()}${shimmerLine()}</div>`).join('');
    const chartLines = Array.from({ length: 4 }, () => '<i></i>').join('');
    return `<main class="algo-page algo-account-loading" aria-busy="true">
        <header class="algo-page-header"><div><div class="algo-breadcrumb">SYSTEMS <span>/</span> STRATEGY MONITOR</div><h1>Algo trader</h1>${renderAccountModeSwitch(mode)}</div><div class="algo-header-status">${shimmerLine('algo-loading-status')}</div></header>
        <p class="sr-only" role="status">Loading ${escapeHtml(label)} account data…</p>
        <section class="algo-loading-stats" aria-hidden="true">${stats}</section>
        <section class="algo-loading-main-grid" aria-hidden="true">
            <article class="card algo-panel algo-loading-panel"><div class="algo-loading-panel-heading">${shimmerLine('algo-loading-heading')}${shimmerLine('algo-loading-short')}</div><div class="algo-loading-chart">${chartLines}</div></article>
            <article class="card algo-panel algo-loading-panel"><div class="algo-loading-panel-heading">${shimmerLine('algo-loading-heading')}</div>${rows}</article>
        </section>
        <article class="card algo-panel algo-loading-panel" aria-hidden="true"><div class="algo-loading-panel-heading">${shimmerLine('algo-loading-heading')}</div>${rows}</article>
    </main>`;
}

function renderSmartRules(settings) {
    if (!settings || typeof settings.entry_drawdown_min_pct !== 'number') return '';
    const min = settings.entry_drawdown_min_pct.toFixed(1);
    const max = settings.entry_drawdown_max_pct.toFixed(1);
    return `<div class="algo-smart-rules" aria-label="Smart SPCX strategy rules">
        <div><span>Entry</span><strong>${min}–${max}% below H20</strong></div>
        <div><span>Cycle size</span><strong>${settings.minimum_cycle_deployment_pct}–${settings.maximum_cycle_deployment_pct}% of free cash</strong></div>
        <div><span>Add</span><strong>At the next H20 signal when price is ${settings.add_drop_from_last_buy_pct}% below the last buy fill; no session wait</strong></div>
        <div><span>Take profit</span><strong>${settings.sideways_trim_fraction_pct}% at +${settings.sideways_trim_profit_pct}%; all at +${settings.full_exit_profit_pct}%</strong></div>
        <div><span>Trading hours</span><strong>${settings.market_hours}</strong></div>
        <div><span>Loss exit</span><strong>No forced loss exit</strong></div>
    </div>`;
}

function smartBuySellActivity(items) {
    return items.filter(item => item?.kind === 'order').filter(item => {
        const titleSide = /\b(buy|sell)\b/i.exec(String(item.title || ''))?.[1]?.toLowerCase();
        const side = String(item.side || titleSide || '').toLowerCase();
        return side === 'buy' || side === 'sell';
    }).slice().sort((a, b) => {
        const time = value => Number.isFinite(Date.parse(value || '')) ? Date.parse(value) : 0;
        return time(b.at) - time(a.at);
    });
}

function renderSmartPositions(snapshot, latestSnapshot) {
    const account = snapshot.account || {};
    const positions = Array.isArray(snapshot.positions) ? snapshot.positions : [];
    const hasBrokerSnapshot = Boolean(snapshot.positions_as_of) || positions.length > 0;
    const updated = snapshot.positions_as_of || latestSnapshot?.timestamp || latestSnapshot?.date;
    let table;
    if (hasBrokerSnapshot) {
        const numeric = value => value === null || value === undefined || !Number.isFinite(Number(value)) ? null : Number(value);
        const rows = positions.length
            ? positions.map(position => {
                const unrealized = numeric(position.unrealized_pl);
                const unrealizedPct = numeric(position.unrealized_plpc);
                return `<tr><td class="algo-momentum-symbol">${escapeHtml(position.symbol || '—')}</td><td>${escapeHtml(String(position.qty ?? '—'))}</td><td>${escapeHtml(money(numeric(position.avg_entry_price)))}</td><td>${escapeHtml(money(numeric(position.current_price)))}</td><td>${escapeHtml(money(numeric(position.market_value)))}</td><td class="${classForReturn(unrealized)}">${escapeHtml(signedMoney(unrealized))}${unrealizedPct === null ? '' : ` <small>(${escapeHtml(signedPercent(100 * unrealizedPct))})</small>`}</td></tr>`;
            }).join('')
            : '<tr><td colspan="6" class="algo-momentum-empty">No open positions.</td></tr>';
        table = `<div class="algo-momentum-table-wrap"><table class="algo-momentum-table algo-momentum-positions-table" aria-label="Smart open positions"><thead><tr><th scope="col">Symbol</th><th scope="col">Qty</th><th scope="col">Avg entry</th><th scope="col">Price</th><th scope="col">Value</th><th scope="col">Unrealized P/L</th></tr></thead><tbody>${rows}</tbody></table></div>`;
    } else {
        const symbolStates = account.symbol_states && typeof account.symbol_states === 'object' && !Array.isArray(account.symbol_states)
            ? account.symbol_states : {};
        const openSymbols = Object.entries(symbolStates)
            .filter(([, state]) => String(state).toLowerCase() === 'long')
            .map(([symbol]) => symbol);
        const hasSnapshotCount = latestSnapshot?.position_count !== null
            && latestSnapshot?.position_count !== undefined
            && Number.isFinite(Number(latestSnapshot.position_count));
        const positionCount = hasSnapshotCount ? Math.max(0, Number(latestSnapshot.position_count)) : openSymbols.length;
        let rows = '<tr><td colspan="6" class="algo-momentum-empty">No open positions.</td></tr>';
        if (positionCount > 0) {
            const symbols = openSymbols.slice(0, positionCount);
            rows = symbols.length
                ? symbols.map(symbol => {
                    const hasValue = positionCount === 1 && symbols.length === 1
                        && latestSnapshot?.invested !== null && latestSnapshot?.invested !== undefined
                        && Number.isFinite(Number(latestSnapshot.invested));
                    return `<tr><td class="algo-momentum-symbol">${escapeHtml(symbol)}</td><td>—</td><td>—</td><td>—</td><td>${hasValue ? escapeHtml(money(Number(latestSnapshot.invested))) : '—'}</td><td>—</td></tr>`;
                }).join('')
                : '<tr><td colspan="6" class="algo-momentum-empty">Position details are unavailable in the latest snapshot.</td></tr>';
        }
        table = `<div class="algo-momentum-table-wrap"><table class="algo-momentum-table algo-momentum-positions-table" aria-label="Smart open positions"><thead><tr><th scope="col">Symbol</th><th scope="col">Qty</th><th scope="col">Avg entry</th><th scope="col">Price</th><th scope="col">Value</th><th scope="col">Unrealized P/L</th></tr></thead><tbody>${rows}</tbody></table></div>`;
    }
    return `<section class="card algo-panel algo-positions-panel">
        <div class="algo-section-heading"><div><span class="algo-eyebrow">POSITIONS</span><h2>Open positions</h2><p>${snapshot.demo_mode ? 'Simulated Smart holdings' : 'Smart paper holdings'} from the latest account snapshot.</p></div></div>
        ${table}
        ${updated ? `<small class="algo-detail-time">Snapshot ${escapeHtml(dateTime(updated))}</small>` : ''}
    </section>`;
}

function planResultLabel(status) {
    if (status === 'matched') return 'MATCH';
    if (status === 'not_matched') return 'NO MATCH';
    return 'UNVERIFIED';
}

function researchProposalTitle(proposal, liveProposal) {
    if (liveProposal) return 'Try a smaller add dip';
    const labels = {
        'Test an entry threshold adjustment': 'Try a small entry tweak',
        'Review the entry pattern': 'Take another look at this entry',
        'Review this entry pattern': 'Take another look at this entry',
        'Keep the current plan': 'The current plan looks good',
        'Keep entry rules unchanged': 'The current entry looks good',
        'Keep exit rules unchanged': 'Keep the exit plan for now',
        'Wait for a verified plan check': 'Let’s get a clearer read',
        'Wait for a verified entry check': 'Let’s get a clearer read',
    };
    return labels[proposal?.title] || proposal?.title || 'No change suggested';
}

function researchProposalCopy(result) {
    if (result?.execution_analysis?.proposal) return result.execution_analysis.proposal.summary;
    const proposal = result?.proposal || {};
    const entryStatus = result?.entry?.evaluation?.status;
    const exitStatus = result?.exit?.evaluation?.status;
    if (entryStatus !== 'matched' && entryStatus !== 'not_matched'
        || exitStatus !== 'matched' && exitStatus !== 'not_matched') {
        return 'We couldn’t get a clear read on this pair, so there’s nothing to change yet.';
    }
    if (Array.isArray(proposal.changes) && proposal.changes.length) {
        return proposal.changes.map(change => {
            const labels = {
                entry_drawdown_min_pct: 'H20 entry minimum',
                entry_drawdown_max_pct: 'H20 entry maximum',
                session_range_location_max_pct: 'session range limit',
            };
            const current = Number(change.current).toFixed(2);
            const proposed = Number(change.proposed).toFixed(2);
            return `Try ${labels[change.parameter] || change.parameter}: ${current}% → ${proposed}%`;
        }).join(' · ');
    }
    if (entryStatus === 'matched' && exitStatus === 'matched') return 'Both points fit the current plan. No tweak needed.';
    if (exitStatus === 'not_matched') return 'The SELL point missed its target. Keep the exit plan for now.';
    if (entryStatus === 'not_matched') return 'The BUY point missed the entry pattern; there isn’t a clear threshold to try yet.';
    return 'No change suggested from this pair.';
}

function renderSmartGrowthAdjustment(comparison) {
    if (!comparison?.research_only || !Array.isArray(comparison.scenarios) || !comparison.scenarios.length) return '';
    const assumptions = comparison.assumptions || {};
    const liveRule = comparison.current_rule || {};
    const outcomes = comparison.scenarios.map(scenario => `<article class="smart-growth-scenario">
        <span>${escapeHtml(String(scenario.elapsed_sessions))} ${scenario.elapsed_sessions === 1 ? 'session' : 'sessions'}</span>
        <strong>Path ${escapeHtml(money(scenario.expected_price))}</strong>
        <small>${escapeHtml(Number(scenario.growth_shortfall_pct).toFixed(2))}% below path</small>
        <small>Candidate buy level ≤${escapeHtml(money(scenario.candidate_trigger_price))}</small>
        <b class="${scenario.would_qualify ? 'qualifies' : ''}">${scenario.would_qualify ? 'Would qualify' : 'No add'}</b>
    </article>`).join('');
    return `<section class="smart-growth-adjustment" aria-label="Growth-adjusted research comparison">
        <div class="smart-growth-heading"><strong>Growth-adjusted research</strong><span>Research only</span></div>
        <p>Using a ${escapeHtml(String(assumptions.monthly_growth_target_pct))}% monthly target gives about ${escapeHtml(Number(assumptions.daily_growth_target_pct).toFixed(3))}% per trading session. This compares the marked price with that projected path; the 1–3% daily swings remain separate from the growth estimate.</p>
        <div class="smart-growth-live-rule">Marked ${escapeHtml(money(comparison.selected_price))} · ${escapeHtml(Number(comparison.actual_pullback_pct).toFixed(2))}% below the ${escapeHtml(money(comparison.last_buy_price))} fill. Current add rule: ${escapeHtml(Number(liveRule.add_drop_from_last_buy_pct).toFixed(2))}% · trigger ${escapeHtml(money(liveRule.trigger_price))} · ${liveRule.would_qualify ? 'qualifies' : 'does not qualify'}</div>
        <div class="smart-growth-scenarios">${outcomes}</div>
        <small>Growth candidate: at least ${escapeHtml(Number(assumptions.minimum_growth_shortfall_pct).toFixed(2))}% below the projected path and ${escapeHtml(Number(assumptions.minimum_actual_pullback_pct).toFixed(2))}% below the last fill. It does not change live settings or place orders. ${escapeHtml(comparison.note || '')}</small>
    </section>`;
}

function renderLiveStrategyReview(result, applying, applyError, demoMode) {
    const analysis = result?.execution_analysis;
    if (!analysis) return '';
    if (!analysis.available) return `<section class="smart-live-review"><strong>Live Smart check</strong><p>${escapeHtml(analysis.reason || 'Live strategy history is unavailable.')}</p></section>`;
    const latest = analysis.daemon?.last_processed_bar
        ? `Latest daemon bar: ${escapeHtml(dateTime(analysis.daemon.last_processed_bar))}.`
        : 'No daemon bar time is available.';
    const lastBuy = analysis.order_history?.filter(order => order.side === 'buy').at(-1);
    const orderNote = lastBuy
        ? `<small>Latest submitted BUY in daemon history: ${escapeHtml(dateTime(lastBuy.at))} · ${escapeHtml(String(lastBuy.qty ?? '—'))} shares at ${escapeHtml(money(Number(lastBuy.limit_price)))}</small>`
        : '';
    const applied = analysis.applied;
    const proposal = analysis.proposal;
    const action = applied
        ? `<p class="smart-live-applied" role="status">Applied to the Smart strategy: ${escapeHtml(Number(applied.previous).toFixed(2))}% → ${escapeHtml(Number(applied.value).toFixed(2))}%. It takes effect on the next daemon check.</p>`
        : proposal
            ? `<div class="smart-live-proposal"><strong>Suggested setting · ${escapeHtml(proposal.label)}</strong><p>${escapeHtml(proposal.summary)}</p><small>This changes when Smart may add to an existing SPCX or ANT position. Other entry, quote, cash, reserve, and order checks still apply. No order is placed by applying it.</small>
                ${demoMode ? '<p class="smart-live-no-change">Live setting changes are unavailable in demo mode.</p>' : `
                <form class="smart-live-apply-form" data-smart-apply-proposal="${escapeHtml(result.id)}">
                    <label>Order token<input type="password" name="order_token" autocomplete="off" spellcheck="false" required ${applying ? 'disabled' : ''}></label>
                    <button type="submit" class="btn btn-primary" ${applying ? 'disabled' : ''}>${applying ? 'Applying…' : `Apply ${Number(proposal.proposed).toFixed(2)}% to Smart`}</button>
                </form>
                ${applyError ? `<p class="smart-live-apply-error" role="alert">${escapeHtml(applyError)}</p>` : ''}`}
            </div>`
            : `<p class="smart-live-no-change">No live setting change is supported by this pair and the recorded daemon history.</p>`;
    const heading = proposal
        ? analysis.daemon?.selected_bar_was_ahead_of_daemon ? 'Would Smart have added?' : 'Why Smart passed on this add'
        : 'Live Smart check';
    const scanLabel = analysis.daemon?.selected_bar_scanned
        ? 'Daemon checked this bar'
        : analysis.daemon?.selected_bar_was_ahead_of_daemon ? 'Waiting for daemon scan' : 'No exact daemon record';
    return `<section class="smart-live-review"><div><strong>${heading}</strong><span>${scanLabel}</span></div><p>${escapeHtml(analysis.explanation || 'The stored strategy history does not explain this pair.')}</p><small>${latest}</small>${orderNote}${action}</section>`;
}

function renderPlanCheckResult(result, applying, applyError, demoMode) {
    if (!result?.entry || !result?.exit) return '';
    const entryEvaluation = result.entry.evaluation || {};
    const exitEvaluation = result.exit.evaluation || {};
    const proposal = result.proposal || {};
    const parameters = entryEvaluation.parameters || {};
    const hasEntryBand = Number.isFinite(Number(parameters.entry_drawdown_min_pct))
        && Number.isFinite(Number(parameters.entry_drawdown_max_pct));
    const referenceSessions = Number(parameters.reference_sessions ?? 20);
    const usedReferenceSessions = Number(entryEvaluation.reference_sessions_used);
    const referenceLabel = entryEvaluation.reference_basis === 'available_history_high'
        ? `Available high · ${Number.isFinite(usedReferenceSessions) ? usedReferenceSessions : 0}/${referenceSessions} sessions`
        : `H20 ${escapeHtml(String(parameters.reference_sessions ?? '—'))}`;
    const entryRules = hasEntryBand
        ? `${referenceLabel} · entry band ${escapeHtml(Number(parameters.entry_drawdown_min_pct).toFixed(2))}–${escapeHtml(Number(parameters.entry_drawdown_max_pct).toFixed(2))}% · session range ≤${escapeHtml(String(parameters.session_range_location_max_pct ?? '—'))}%`
        : '';
    const sellTarget = exitEvaluation.sell_signal === 'full_exit' ? exitEvaluation.sell_targets?.full_exit
        : exitEvaluation.sell_signal === 'sideways_trim' ? exitEvaluation.sell_targets?.sideways_trim : null;
    const entryReference = Number(result.exit.entry_reference_price);
    const sellReturn = Number.isFinite(Number(sellTarget)) && entryReference > 0
        ? `Target ${escapeHtml(money(sellTarget))} · ${escapeHtml(signedPercent((Number(sellTarget) / entryReference - 1) * 100))} from ${escapeHtml(money(entryReference))} entry`
        : '';
    const usesDailyDemoCandles = demoMode
        && [entryEvaluation, exitEvaluation].some(evaluation => evaluation.data_resolution === '1D');
    const resolutionNote = usesDailyDemoCandles
        ? '<p class="smart-research-resolution-note">3M and ALL demo checks use daily Yahoo Finance candles; live Smart confirms signals on 5-minute bars.</p>'
        : '';
    return `<div class="smart-research-result" aria-live="polite">
        <div class="smart-research-result-heading"><strong>Here’s what Smart saw</strong><span>${escapeHtml(result.exit.sell_signal === 'full_exit' ? 'Full exit' : result.exit.sell_signal === 'sideways_trim' ? 'Trim' : '')}</span></div>
        <div class="smart-research-result-grid">
            <article><strong class="${entryEvaluation.status === 'matched' ? 'matched' : entryEvaluation.status === 'not_matched' ? 'not-matched' : ''}">BUY · ${planResultLabel(entryEvaluation.status)}</strong><span>${escapeHtml(result.entry.symbol)} · ${escapeHtml(dateTime(result.entry.timestamp))} · ${escapeHtml(money(result.entry.price))}</span><p>${escapeHtml(entryEvaluation.reason || 'No entry reason was returned.')}</p>${entryRules ? `<small>${entryRules}</small>` : ''}</article>
            <article><strong class="${exitEvaluation.status === 'matched' ? 'matched' : exitEvaluation.status === 'not_matched' ? 'not-matched' : ''}">SELL · ${planResultLabel(exitEvaluation.status)}</strong><span>${escapeHtml(result.exit.symbol)} · ${escapeHtml(dateTime(result.exit.timestamp))} · ${escapeHtml(money(result.exit.price))}</span><p>${escapeHtml(exitEvaluation.reason || 'No exit reason was returned.')}</p>${sellReturn ? `<small>${sellReturn}</small>` : ''}</article>
        </div>
        ${resolutionNote}
        <div class="smart-research-proposal"><strong>Research idea · ${escapeHtml(researchProposalTitle(proposal, result.execution_analysis?.proposal))}</strong><p>${escapeHtml(researchProposalCopy(result))}</p><small>Checking a pair never places an order.</small></div>
        ${renderSmartGrowthAdjustment(result.execution_analysis?.growth_adjustment)}
        ${renderLiveStrategyReview(result, applying, applyError, demoMode)}
    </div>`;
}

function renderSmartResearchPair({ entry = null, exit = null, checking = false, result = null, error = '', applying = false, applyError = '', demoMode = false } = {}) {
    const nextStep = !entry ? 'Click a chart point for BUY, then click a later point for SELL.'
        : !exit ? `BUY picked. Now click a later ${entry.symbol} point for SELL.`
            : 'Pair checked. Click another point to start a fresh BUY and SELL pair.';
    const selectedPair = `<div class="smart-research-pair" aria-label="Selected research pair">
        <div><strong>BUY entry</strong><span>${entry ? `${escapeHtml(entry.symbol)} · ${escapeHtml(dateTime(entry.timestamp))} · ${escapeHtml(money(entry.price))}` : 'Select a chart point'}</span></div>
        <div><strong>SELL exit</strong><span>${exit ? `${escapeHtml(exit.symbol)} · ${escapeHtml(dateTime(exit.timestamp))} · ${escapeHtml(money(exit.price))}` : 'Select a later point'}</span></div>
        ${entry || exit ? `<button type="button" class="smart-research-clear" data-smart-pair-clear ${checking || applying ? 'disabled' : ''}>Clear</button>` : ''}
    </div>`;
    return `<section class="card algo-panel algo-smart-research-panel" aria-label="Smart research pair check">
        <div class="algo-smart-research-heading"><div><span class="smart-research-eyebrow">RESEARCH</span><h4>Check a pair</h4><p>Click once for BUY, then click a later chart point for SELL. Smart checks the pair right away. Every checked pair is kept for research.</p></div><span>${checking ? 'Checking…' : result ? 'Checked' : 'Ready'}</span></div>
        ${selectedPair}
        ${!checking && !result ? `<p class="smart-research-help">${escapeHtml(nextStep)}</p>` : ''}
        ${checking ? '<p class="smart-research-help" role="status">Checking your pair…</p>' : ''}
        ${error ? `<p class="smart-candidate-error" role="alert">${escapeHtml(error)}</p>` : ''}
        ${renderPlanCheckResult(result, applying, applyError, demoMode)}
    </section>`;
}

function renderSmartStockCharts(stockCharts, stockChartsLoading, charts, demoMode, range, smartPair = {}) {
    const activePair = [smartPair.entry, smartPair.exit].filter(Boolean);
    const sourceLabel = demoMode
        ? stockCharts?.SPCX?.source_label || stockCharts?.ANT?.source_label || 'Yahoo Finance · yfinance'
        : 'Alpaca bars';
    const cards = ['SPCX', 'ANT'].map(symbol => {
        const chart = stockCharts?.[symbol] || {};
        const points = stockChartPoints(chart, range);
        const first = points[0] ? Number(points[0].price) : null;
        const latest = points.at(-1) ? Number(points.at(-1).price) : null;
        const change = first > 0 && latest !== null ? (latest / first - 1) * 100 : null;
        const content = stockChartsLoading
            ? '<div class="algo-loading-chart algo-stock-chart-loading" aria-hidden="true"><i></i><i></i><i></i></div>'
            : chart.error
                ? `<div class="algo-chart-empty algo-stock-chart-empty" role="status">${escapeHtml(symbol)} price history could not be loaded. <button type="button" class="btn btn-secondary" data-action="retry-stock-history">Retry</button></div>`
                : renderStockChart(symbol, chart, range, charts, activePair);
        const changeClass = classForReturn(change);
        return `<article class="algo-stock-chart-card" data-chart-readout>
            <div class="algo-stock-chart-heading"><div><h3>${symbol}</h3><span>${range} · USD</span></div><div class="algo-stock-chart-summary"><strong data-chart-value data-default-chart-value="${escapeHtml(money(latest))}">${escapeHtml(money(latest))}</strong><span data-chart-change data-default-chart-change="${escapeHtml(signedPercent(change))}" data-default-chart-change-class="${changeClass}" class="${changeClass}">${escapeHtml(signedPercent(change))}</span></div></div>
            ${content}
        </article>`;
    }).join('');
    return `<section class="algo-smart-stock-charts" aria-label="Smart account stock charts">
        <div class="algo-smart-stock-title"><div><span class="algo-eyebrow">SMART STOCKS</span><h3>SPCX &amp; ANT</h3></div><span>${escapeHtml(sourceLabel)}</span></div>
        <div class="algo-range-controls algo-stock-range-controls" role="group" aria-label="Smart stock chart time range">${RANGES.map(value => `<button type="button" class="algo-range-btn ${range === value ? 'active' : ''}" data-stock-range="${value}" aria-pressed="${range === value}">${value}</button>`).join('')}</div>
        <div class="algo-smart-stock-grid">${cards}</div>
    </section>`;
}

export function renderAccountPage({ mode, snapshot, settings, range, activityPage, charts, historyLoading = false, historyError = '', stockCharts = {}, stockChartsLoading = false, stockChartRange = '1M', smartPair = {} }) {
    const isSmart = mode === 'smart';
    const account = snapshot.account || {};
    const demoMode = snapshot.demo_mode === true;
    const performance = snapshot.performance || {};
    const metrics = performance.metrics || {};
    const history = performance.history || [];
    const sourceActivities = Array.isArray(snapshot.activity) ? snapshot.activity : [];
    const activities = isSmart ? smartBuySellActivity(sourceActivities) : sourceActivities;
    const activityPageCount = Math.max(1, Math.ceil(activities.length / ACTIVITY_PAGE_SIZE));
    activityPage = Math.min(activityPage, activityPageCount - 1);
    const activityStart = activityPage * ACTIVITY_PAGE_SIZE;
    const visibleActivities = activities.slice(activityStart, activityStart + ACTIVITY_PAGE_SIZE);
    const latestSnapshot = performance.latest_snapshot || history[history.length - 1];
    const hasPositionSnapshot = Array.isArray(snapshot.positions)
        && (Boolean(snapshot.positions_as_of) || snapshot.positions.length > 0);
    const openPositionCount = hasPositionSnapshot ? snapshot.positions.length : latestSnapshot?.position_count ?? '—';
    const historyContent = historyLoading
        ? `<div class="algo-loading-chart algo-account-history-skeleton" aria-hidden="true">${Array.from({ length: 4 }, () => '<i></i>').join('')}</div>`
        : historyError
            ? '<div class="algo-chart-empty" role="status">' + escapeHtml(historyError) + ' <button type="button" class="btn btn-secondary" data-action="retry-history">Retry</button></div>'
            : renderChart(history, range, charts);
    const pauseReasons = Array.isArray(account.entry_pause_reasons) ? account.entry_pause_reasons : [];
    const marketStatus = String(account.market_status || account.market_state || '').toUpperCase();
    const regimeLabel = String(account.regime || 'unknown').replaceAll('_', ' ').toUpperCase();
    const scanStatus = String(account.last_scan_status || 'unknown').trim() || 'unknown';
    const coordinatorStatusLabel = demoMode ? 'DEMO' : ['ok', 'complete', 'completed', 'success', 'succeeded'].includes(scanStatus.toLowerCase())
        ? 'OK' : scanStatus.replaceAll('_', ' ').toUpperCase();
    const regimeEngineLabel = String(account.regime_engine || 'unknown').replaceAll('_', ' ').toUpperCase();
    const closedMarketQuotePause = marketStatus === 'CLOSED'
        && pauseReasons.length === 1
        && pauseReasons[0] === 'owned positions lack fresh protective quotes';
    const smartMarketClosedPause = isSmart
        && marketStatus === 'CLOSED'
        && account.entries_paused === true
        && pauseReasons.length === 1
        && pauseReasons[0] === 'Smart extended-hours session is closed';
    const equityMarketClosedPause = !isSmart
        && marketStatus === 'CLOSED'
        && account.entries_paused === true
        && pauseReasons.length === 1
        && pauseReasons[0] === 'Equity market is closed';
    const marketClosedPause = closedMarketQuotePause || smartMarketClosedPause || equityMarketClosedPause;
    const entryStatus = marketClosedPause ? 'MARKET CLOSED' : account.entries_paused === true ? 'ENTRIES PAUSED' : account.entries_paused === false ? 'ENTRIES ENABLED' : 'ENTRY STATUS UNKNOWN';
    const entryClass = marketClosedPause ? 'algo-state-pill market-closed' : account.entries_paused === true ? 'algo-state-pill paused' : account.entries_paused === false ? 'algo-state-pill' : 'algo-state-pill unknown';
    const pauseNoticeTitle = marketClosedPause ? 'Market closed' : 'New entries are paused';
    const pauseNoticeDetail = smartMarketClosedPause
        ? 'The Smart marks and regime shown are from the last eligible trading session. New entries can resume when premarket opens.'
        : closedMarketQuotePause
        ? 'Protective quotes will be checked again when the market reopens. New entries remain paused until then.'
        : pauseReasons.join(' · ');
    const strategyListLabel = account.active_strategies_label || (isSmart ? 'Strategies available in this regime' : 'Active strategies');
    const noStrategiesMessage = isSmart ? 'No enabled strategy sleeves for this regime' : 'No active equity or options strategies';
    const strategyScope = isSmart
        ? `${regimeLabel} regime · ${regimeEngineLabel} engine`
        : `${account.universe_count ?? 0} equity tickers · options sleeves included`;
    const emptyActivityLabel = isSmart
        ? 'No buy or sell activity yet.'
        : 'No recent scans, signals or order journal entries are available.';
    const activityDescription = demoMode
        ? (isSmart ? 'Example buy and sell orders only; no orders are sent' : 'All entries shown here are simulated')
        : (isSmart ? 'Smart paper orders, with redundant historical SGOV sweeps omitted' : 'Entries are read from the Algo state and trade journal');
    const activityRows = activities.length
        ? `<ol class="algo-activity-list">${visibleActivities.map(item => `<li class="algo-activity-item"><span class="algo-activity-icon ${escapeHtml(item.kind)}" aria-hidden="true">${activityIcon(item.kind)}</span><div class="algo-activity-content"><div class="algo-activity-title"><strong>${escapeHtml(item.title)}</strong><time>${escapeHtml(timeOnly(item.at))}</time></div><p>${escapeHtml(item.detail || '')}</p><span class="algo-activity-tag ${statusClass(item.status)}">${escapeHtml(item.status || item.kind)}</span></div></li>`).join('')}</ol>`
        : `<div class="algo-empty">${emptyActivityLabel}</div>`;
    const activityPagination = activities.length
        ? `<div class="journal-pagination algo-activity-pagination"><span>Showing ${activityStart + 1}–${Math.min(activityStart + visibleActivities.length, activities.length)} of ${activities.length} entries · ${ACTIVITY_PAGE_SIZE} per page</span>${activityPageCount > 1 ? `<div class="journal-pagination-actions"><button type="button" class="btn btn-secondary" data-activity-page="${activityPage - 1}" ${activityPage === 0 ? 'disabled' : ''} aria-label="Previous activity page">Previous</button><span>Page ${activityPage + 1} of ${activityPageCount}</span><button type="button" class="btn btn-secondary" data-activity-page="${activityPage + 1}" ${activityPage >= activityPageCount - 1 ? 'disabled' : ''} aria-label="Next activity page">Next</button></div>` : ''}</div>`
        : '';

    const html = `<main class="algo-page">
        <header class="algo-page-header">
            <div><div class="algo-breadcrumb">SYSTEMS <span>/</span> STRATEGY MONITOR</div><h1>Algo trader</h1>${renderAccountModeSwitch(mode)}</div>
            <div class="algo-header-status"><span class="algo-demo-tag"><i></i> ${demoMode ? 'SIMULATED DEMO' : `ALPACA ${isSmart ? 'SMART ' : ''}PAPER`}</span><span class="${entryClass}"><i></i> ${entryStatus}</span></div>
        </header>

        ${demoMode ? '<section class="algo-demo-notice"><span class="algo-notice-mark">i</span><p><strong>Example data only.</strong> Prices, account values, signals and activity below are simulated. No strategy is running and no orders are sent.</p></section>' : ''}
        ${account.entries_paused && pauseReasons.length ? `<section class="algo-paused-notice ${marketClosedPause ? 'market-closed' : ''}"><strong>${pauseNoticeTitle}</strong><span>${escapeHtml(pauseNoticeDetail)}</span></section>` : ''}

        <section class="algo-kpi-grid" aria-label="Algo account KPIs">
            <article class="algo-kpi algo-kpi-featured"><div class="algo-kpi-label">ACCOUNT EQUITY</div><strong>${money(metrics.equity)}</strong><div class="algo-kpi-foot"><span>${isSmart ? 'Open positions' : 'Cash'} ${isSmart ? latestSnapshot?.position_count ?? '—' : money(latestSnapshot?.cash)}</span>${isSmart ? '' : `<span>Invested ${money(latestSnapshot?.invested)}</span>`}</div><div class="algo-kpi-spark"><svg viewBox="0 0 120 32" aria-hidden="true"><path d="${sparklinePath(history)}"/></svg></div></article>
            <article class="algo-kpi"><div class="algo-kpi-label">EQUITY CHANGE</div><strong class="${classForReturn(metrics.total_return_pct)}">${signedPercent(metrics.total_return_pct)}</strong><div class="algo-kpi-foot"><span class="${classForReturn(metrics.total_pnl)}">${signedMoney(metrics.total_pnl)}</span><span>since first snapshot</span></div></article>
            <article class="algo-kpi"><div class="algo-kpi-label">LATEST DAILY P&amp;L</div><strong class="${classForReturn(metrics.daily_pnl)}">${signedMoney(metrics.daily_pnl)}</strong><div class="algo-kpi-foot"><span class="${classForReturn(metrics.daily_pnl_pct)}">${signedPercent(metrics.daily_pnl_pct, 3)}</span><span>last account snapshot</span></div></article>
            <article class="algo-kpi"><div class="algo-kpi-label">MAX DRAWDOWN</div><strong class="algo-kpi-negative">${metrics.max_drawdown_pct === null ? '—' : `${metrics.max_drawdown_pct.toFixed(2)}%`}</strong><div class="algo-kpi-foot"><span>snapshot series</span><span>${historyLoading ? 'Loading history…' : history.length + ' points'}</span></div></article>
            <article class="algo-kpi"><div class="algo-kpi-label">${isSmart ? 'OPEN POSITIONS' : 'EQUITY OPEN POSITIONS'}</div><strong>${isSmart ? openPositionCount : latestSnapshot?.position_count ?? '—'}</strong><div class="algo-kpi-foot"><span>Active strategies</span><span>${account.active_strategies?.length ?? 0}</span></div></article>
        </section>

        <section class="algo-primary-grid">
            <article class="card algo-panel algo-chart-panel" data-chart-readout>
                <div class="algo-section-heading algo-chart-heading"><div><span class="algo-eyebrow">ACCOUNT PERFORMANCE</span><h2>Equity history</h2><p>Recorded paper-account equity · USD</p></div><div class="algo-chart-summary"><strong data-chart-value data-default-chart-value="${money(metrics.equity)}">${money(metrics.equity)}</strong><span data-chart-change data-default-chart-change="${signedPercent(metrics.total_return_pct)}" data-default-chart-change-class="${classForReturn(metrics.total_return_pct)}" class="${classForReturn(metrics.total_return_pct)}">${signedPercent(metrics.total_return_pct)}</span></div></div>
                <div class="algo-range-controls" role="group" aria-label="Chart time range">${RANGES.map(value => `<button type="button" class="algo-range-btn ${range === value ? 'active' : ''}" data-range="${value}" aria-pressed="${range === value}">${value}</button>`).join('')}</div>
                <div class="algo-chart-wrap">${historyContent}</div>
                <div class="algo-chart-legend"><span><i></i> Account equity</span><span>Times: ${escapeHtml(localTimeZone())}</span></div>
                ${isSmart ? renderSmartStockCharts(stockCharts, stockChartsLoading, charts, demoMode, stockChartRange, smartPair) : ''}
            </article>

            <article class="card algo-panel algo-strategy-panel">
                <div class="algo-section-heading"><div><span class="algo-eyebrow">COORDINATOR</span><h2>${escapeHtml(regimeLabel)}</h2></div><span class="algo-state-pill"><i></i> ${escapeHtml(coordinatorStatusLabel)}</span></div>
                <div class="algo-strategy-score"><div class="algo-score-ring"><span>${account.active_strategies?.length ?? 0}</span><small>/strats</small></div><div><strong>${escapeHtml(strategyListLabel)}</strong><span>${isSmart ? escapeHtml(strategyScope) : strategyScope}</span></div></div>
                <div class="algo-active-strategy-list">${(account.active_strategies || []).map(strategy => `<span>${escapeHtml(strategy)}</span>`).join('') || `<span class="algo-muted-text">${escapeHtml(noStrategiesMessage)}</span>`}</div>
                ${isSmart ? renderSmartRules(settings) : ''}
                <div class="algo-strategy-list"><div><span>Last scan</span><strong>${escapeHtml(dateTime(account.last_scan_at))}</strong></div><div><span>Account mode</span><strong>${demoMode ? 'Simulated demo' : `Alpaca ${isSmart ? 'Smart ' : ''}paper`}</strong></div><div><span>Sharpe ratio</span><strong>${metrics.sharpe_ratio === null ? '—' : metrics.sharpe_ratio.toFixed(2)} <small>${demoMode ? 'sample series' : 'snapshot based'}</small></strong></div></div>
            </article>
            ${isSmart ? renderSmartResearchPair({ ...smartPair, demoMode }) : ''}
        </section>

        ${isSmart ? '' : renderStrategyPerformance(snapshot.strategy_performance, false, settings, demoMode, { smart: false })}

        ${demoMode ? '<section class="algo-demo-notice"><span class="algo-notice-mark">i</span><p><strong>Setup required.</strong> Connect Alpaca and the Algo Trader service to load real account history and edit strategy settings.</p></section>' : ''}

        <section class="algo-secondary-grid algo-secondary-grid-equity">
            ${isSmart ? renderSmartPositions(snapshot, latestSnapshot) : ''}
            <article class="card algo-panel algo-activity-panel">
                <div class="algo-section-heading"><div><span class="algo-eyebrow">${isSmart ? 'ORDERS &amp; JOURNAL' : 'EQUITY, OPTIONS &amp; JOURNAL'}</span><h2>${isSmart ? 'Order history' : 'Latest activity'}</h2></div><span class="algo-feed-label"><i></i> ${demoMode ? 'SIMULATED' : isSmart ? 'PAPER' : 'REFRESHING'}</span></div>
                ${activityRows}${activityPagination}
                <div class="algo-view-more"><span>${activityDescription}</span><span aria-hidden="true">↻</span></div>
            </article>
        </section>

    </main>`;
    return { html, activityPage };
}
