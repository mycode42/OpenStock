import { escapeHtml } from '../escape.js';
import { signedPercent, signedScore, dateTime, timeOnly, classForReturn, statusClass } from './format.js';
import { renderAccountSwitch } from './account-view.js';

function renderRunDetail(run) {
    if (!run) return '<div class="algo-empty">No simulation reports are available yet.</div>';
    if (Array.isArray(run.options_lab_results)) {
        const rows = run.options_lab_results.map(item => {
            const metrics = item.oos_metrics && Object.keys(item.oos_metrics).length ? item.oos_metrics : item.exploratory || {};
            const format = (key, value) => typeof value !== 'number' ? String(value)
                : /return|drawdown|win_rate/.test(key) ? `${(Math.abs(value) <= 1 ? value * 100 : value).toFixed(1)}%`
                    : value.toFixed(2);
            const metricText = Object.entries(metrics).slice(0, 4)
                .map(([key, value]) => `${key.replaceAll('_', ' ')} ${format(key, value)}`)
                .join(' · ');
            return `<tr><td>${escapeHtml(item.underlying || '—')}</td><td>${escapeHtml(item.status || 'unknown')}</td><td>${item.observed_oos_trades ?? item.exploratory?.trade_count ?? '—'}</td><td>${escapeHtml(metricText || item.error || '—')}</td></tr>`;
        }).join('');
        return `<div class="algo-research-detail-head"><div><span class="algo-eyebrow">OPTIONS LAB RUN</span><h3>${escapeHtml(run.date_label || run.date || 'Undated run')}</h3></div><span class="algo-status-pill ${statusClass(run.status)}">${escapeHtml(run.status || 'unknown')}</span></div>
            <p class="algo-research-note">${escapeHtml(run.result || 'Options research run')}</p>
            <div class="algo-run-metrics"><div><span>Strategies</span><strong>${run.active_trials ?? 0}</strong></div><div><span>Underlyings</span><strong>${run.options_lab_results.length}</strong></div><div><span>Observed OOS trades</span><strong>${run.trades ?? '—'}</strong></div><div><span>Errors</span><strong>${run.errors ?? '—'}</strong></div></div>
            ${rows ? `<table class="lab-table"><thead><tr><th>Underlying</th><th>Status</th><th>OOS trades</th><th>Metrics</th></tr></thead><tbody>${rows}</tbody></table>` : '<p class="algo-research-note">No underlying results are available.</p>'}
            <small class="algo-detail-time">${run.created_at ? `Started ${escapeHtml(dateTime(run.created_at))}` : ''} · research only</small>`;
    }
    if (Array.isArray(run.options_strategies)) {
        const completed = run.options_strategies.filter(strategy => strategy.status === 'completed').length;
        const errors = run.options_strategies.filter(strategy => strategy.status === 'error').length;
        const sleeves = Object.values(run.sleeves || {}).filter(item => item && item.trades);
        const sleeveLines = sleeves.map(item => `${item.label}: ${signedMoneyText(item.net_pnl_usd)} · ${item.trades} trades · win ${percentText(item.win_rate)} · PF ${item.profit_factor ?? '—'} · worst drawdown ${percentText(item.worst_drawdown)}`).join(' · ');
        const strategies = run.options_strategies.map(strategy => `${strategy.name.replaceAll('_', ' ')}: ${strategy.status}`).join(' · ');
        return `<div class="algo-research-detail-head"><div><span class="algo-eyebrow">OPTIONS RESEARCH RUN</span><h3>${escapeHtml(run.date || 'Undated run')}</h3></div><span class="algo-status-pill ${statusClass(run.status)}">${escapeHtml(run.status || 'unknown')}</span></div>
            <p class="algo-research-note">${escapeHtml(run.result || 'Options research result unavailable')}</p>
            <div class="algo-run-metrics"><div><span>Strategies</span><strong>${run.active_trials ?? 0}</strong></div><div><span>Completed</span><strong>${completed}</strong></div><div><span>Net P/L</span><strong class="${classForReturn(run.net_pnl_usd)}">${signedMoneyText(run.net_pnl_usd)}</strong></div><div><span>Trades</span><strong>${run.trades ?? '—'}</strong></div><div><span>Worst drawdown</span><strong>${percentText(run.worst_drawdown)}</strong></div><div><span>Errors</span><strong>${errors}</strong></div></div>
            <p class="algo-research-note">${escapeHtml(sleeveLines || 'No sleeve P/L yet for this run')}</p>
            <p class="algo-research-note">${escapeHtml(strategies || 'No strategy results')}</p>
            <small class="algo-detail-time">${run.created_at ? `Completed ${escapeHtml(dateTime(run.created_at))}` : 'Completion time unavailable'} · research only</small>`;
    }
    const strategyFitness = Array.isArray(run.strategy_fitness) ? run.strategy_fitness : [];
    return `<div class="algo-research-detail-head"><div><span class="algo-eyebrow">RESEARCH RUN</span><h3>${escapeHtml(run.date || 'Undated run')}</h3></div><span class="algo-status-pill ${statusClass(run.status)}">${escapeHtml(run.status || 'unknown')}</span></div>
        <p class="algo-research-note">${escapeHtml(run.result || 'Research result unavailable')}${run.portfolio_status && run.portfolio_status !== 'unavailable' ? ` · portfolio replay ${escapeHtml(run.portfolio_status)}` : ''}</p>
        ${run.factor_model ? `<div class="algo-run-metrics"><div><span>Factor model</span><strong>${escapeHtml(run.factor_model.family)}</strong></div><div><span>Observations</span><strong>${run.factor_model.observations ?? '—'}</strong></div><div><span>Rolling evaluations</span><strong>${run.factor_model.rolling_evaluations ?? '—'}</strong></div><div><span>Forward horizon</span><strong>${run.factor_model.forward_horizon_sessions ?? '—'} sessions</strong></div></div><p class="algo-research-note">Discovery ${escapeHtml(run.discovery_status)}${run.discovery_reason ? ` · ${escapeHtml(run.discovery_reason)}` : ''}</p>` : `<div class="algo-run-metrics"><div><span>Active trials</span><strong>${run.active_trials ?? '—'}</strong></div><div><span>Portfolio return</span><strong class="${classForReturn(run.portfolio_return_pct)}">${signedPercent(run.portfolio_return_pct)}</strong></div></div>`}
        ${strategyFitness.length ? `<section class="algo-strategy-fitness"><div class="algo-strategy-fitness-title"><strong>Strategy fitness</strong><span>Out-of-sample score</span></div><div class="algo-strategy-fitness-grid algo-strategy-fitness-header"><span>Strategy</span><span>Current</span><span>Δ vs last run</span></div>${strategyFitness.map(strategy => `<div class="algo-strategy-fitness-grid"><span>${escapeHtml(String(strategy.name || '').replaceAll('_', ' '))}</span><strong class="${classForReturn(strategy.fitness)}">${signedScore(strategy.fitness)}</strong><strong class="${classForReturn(strategy.delta_vs_previous)}"${strategy.previous_run_date ? ` title="Compared with ${escapeHtml(strategy.previous_run_date)}"` : ''}>${signedScore(strategy.delta_vs_previous)}</strong></div>`).join('')}</section>` : ''}
        <small class="algo-detail-time">${run.created_at ? `Completed ${escapeHtml(dateTime(run.created_at))}` : ''}${run.duration_seconds !== null && run.duration_seconds !== undefined ? ` · ${Math.round(run.duration_seconds / 60)} min` : ''}</small>`;
}

const RUNS_PER_PAGE = 10;

// The P/L a run is judged by: net P/L for options, portfolio return for equity. Runs without one are not filtered out
// by profit or loss.
export function runPnl(run) {
    if (Array.isArray(run.options_lab_results)) {
        const returns = run.options_lab_results.map(item => item.oos_metrics?.total_return_pct ?? item.exploratory?.total_return)
            .filter(value => value !== null && value !== undefined && Number.isFinite(Number(value))).map(Number);
        if (returns.length) return returns.reduce((sum, value) => sum + value, 0) / returns.length;
    }
    const value = Array.isArray(run.options_strategies) ? run.net_pnl_usd : run.portfolio_return_pct;
    return value === null || value === undefined || !Number.isFinite(Number(value)) ? null : Number(value);
}

export function filterRuns(history, filter) {
    if (filter === 'profitable') return history.filter(run => (runPnl(run) ?? 0) > 0);
    if (filter === 'losing') return history.filter(run => (runPnl(run) ?? 0) < 0);
    return history;
}

function signedMoneyText(value) {
    if (value === null || value === undefined || !Number.isFinite(Number(value))) return '—';
    const number = Number(value);
    return `${number >= 0 ? '+' : '−'}$${Math.abs(number).toLocaleString('en-US', { maximumFractionDigits: 0 })}`;
}

function percentText(value) {
    if (value === null || value === undefined || !Number.isFinite(Number(value))) return '—';
    const number = Number(value);
    return `${(Math.abs(number) <= 1 ? number * 100 : number).toFixed(1)}%`;
}

function renderRunPager(page, pageCount, total) {
    if (pageCount <= 1) return '';
    return `<nav class="algo-run-pager" aria-label="Research history pages"><span>${total} runs · Page ${page} of ${pageCount}</span><div class="algo-run-pager-actions"><button type="button" class="btn btn-sm btn-secondary" data-research-page="${page - 1}" aria-label="Previous page" ${page <= 1 ? 'disabled' : ''}>Previous</button><button type="button" class="btn btn-sm btn-secondary" data-research-page="${page + 1}" aria-label="Next page" ${page >= pageCount ? 'disabled' : ''}>Next</button></div></nav>`;
}

function renderHistorySection({ group, title, description, runs = [], filter = 'all', selectedDate = null, page = 1, loading = false, error = '' }) {
    if (loading && !runs.length) return `<section class="card algo-panel algo-history-panel"><div class="algo-section-heading"><div><span class="algo-eyebrow">EXPERIMENT ARCHIVE</span><h2>${title}</h2></div></div><p class="algo-empty">Loading ${title.toLowerCase()}…</p></section>`;
    if (error && !runs.length) return `<section class="card algo-panel algo-history-panel"><div class="algo-section-heading"><div><span class="algo-eyebrow">EXPERIMENT ARCHIVE</span><h2>${title}</h2></div></div><p class="algo-empty">${escapeHtml(error)}</p><button type="button" class="btn btn-secondary" data-research-action="retry">Retry</button></section>`;
    const filteredRuns = filterRuns(runs, filter).slice().sort((a, b) => String(b.date || '').localeCompare(String(a.date || '')));
    const activeDate = filteredRuns.some(run => run.date === selectedDate) ? selectedDate : filteredRuns[0]?.date || null;
    const selectedRun = filteredRuns.find(run => run.date === activeDate) || null;
    const pageCount = Math.max(1, Math.ceil(filteredRuns.length / RUNS_PER_PAGE));
    const currentPage = Math.min(Math.max(1, Number(page) || 1), pageCount);
    const pageRuns = filteredRuns.slice((currentPage - 1) * RUNS_PER_PAGE, currentPage * RUNS_PER_PAGE);
    const rows = pageRuns.map(run => {
        const optionsRun = Array.isArray(run.options_strategies) || Array.isArray(run.options_lab_results);
        const runLabel = run.date_label && String(run.date_label).includes('T') ? dateTime(run.date_label)
            : run.date_label || (String(run.date || '').includes('T') ? dateTime(run.date) : run.date) || 'Undated';
        const returnValue = Array.isArray(run.options_strategies) ? signedMoneyText(run.net_pnl_usd) : signedPercent(run.portfolio_return_pct);
        const returnLabel = Array.isArray(run.options_strategies) ? `net P/L · ${run.trades ?? 0} trades`
            : Array.isArray(run.options_lab_results) ? `underlying results · ${run.trades ?? 0} trades` : 'portfolio return';
        return `<button type="button" role="listitem" class="algo-run-row ${run.date === activeDate ? 'selected' : ''}" data-research-group="${group}" data-run-date="${escapeHtml(run.date)}" aria-pressed="${run.date === activeDate}"><span class="algo-run-version">${escapeHtml(runLabel)}<small>${run.created_at ? escapeHtml(timeOnly(run.created_at)) : 'saved report'}</small></span><span class="algo-run-name">${escapeHtml(run.result || 'Research report')}<small>${escapeHtml(optionsRun ? 'options research · research only' : run.portfolio_status || 'portfolio result unavailable')} · ${run.active_trials ?? '—'} ${optionsRun ? 'strategies' : 'active trials'}</small></span><span class="algo-run-return ${classForReturn(optionsRun ? run.net_pnl_usd : run.portfolio_return_pct)}">${returnValue}<small>${returnLabel}</small></span><span class="algo-status-pill ${statusClass(run.status)}">${escapeHtml(run.status || 'unknown')}</span><span class="algo-run-chevron">›</span></button>`;
    }).join('');
    const filterButtons = [['all', 'All runs'], ['profitable', 'Profitable'], ['losing', 'Losing']].map(([key, label]) => `<button type="button" data-research-group="${group}" data-research-filter="${key}" class="${filter === key ? 'active' : ''}" aria-pressed="${filter === key}">${label}</button>`).join('');
    return `<section class="card algo-panel algo-history-panel" id="${group}-algo-history">
        <div class="algo-section-heading algo-history-heading"><div><span class="algo-eyebrow">EXPERIMENT ARCHIVE</span><h2>${title}</h2><p>${escapeHtml(description)}</p>${error ? `<p class="algo-research-note">${escapeHtml(error)}</p>` : ''}</div><div class="algo-history-filters" role="group" aria-label="Filter ${group} research runs">${filterButtons}</div></div>
        <div class="algo-history-layout"><div class="algo-run-column"><div class="algo-run-list" role="list">${rows || '<div class="algo-empty">No reports match this filter.</div>'}</div>${renderRunPager(currentPage, pageCount, filteredRuns.length).replaceAll('data-research-page=', `data-research-group="${group}" data-research-page=`)}</div>
            <aside class="algo-run-detail">${renderRunDetail(selectedRun)}</aside></div>
    </section>`;
}

export function renderResearchPage({ snapshot, optionsArchive, filters = {}, selectedDates = {}, pages = {}, loading = false, optionsLoading = false, error = '', optionsError = '' }) {
    const equityRuns = snapshot?.research?.history || [];
    const optionRuns = optionsArchive?.history || [];
    const demoMode = snapshot?.demo_mode === true || optionsArchive?.demo_mode === true;
    const switchHtml = renderAccountSwitch({ active: 'equity', ariaLabel: 'Research view', attribute: 'data-research-mode', options: [['equity', 'Equity'], ['smart', 'Smart']] });
    const html = `<main class="algo-page algo-research-page">
        <header class="algo-page-header"><div><div class="algo-breadcrumb">SYSTEMS <span>/</span> RESEARCH ARCHIVE</div><h1>Research</h1>${switchHtml}</div><div class="algo-header-status"><span class="algo-demo-tag"><i></i> ${demoMode ? 'DEMO RESEARCH' : 'EQUITY + OPTIONS RESEARCH'}</span></div></header>
        <section id="research-data-status" class="card data-status-panel"></section>
        <div id="research-lab-slot"></div>
        ${renderHistorySection({ group: 'equity', title: 'Equity simulation history', description: demoMode ? 'Example strategy research reports for preview only.' : 'Daily saved equity simulation reports from the Algo Trader archive.', runs: equityRuns, filter: filters.equity, selectedDate: selectedDates.equity, page: pages.equity, loading, error })}
        ${renderHistorySection({ group: 'options', title: 'Options research runs', description: demoMode ? 'Example options research reports for preview only.' : 'Saved options research runs and their per-underlying validation results.', runs: optionRuns, filter: filters.options, selectedDate: selectedDates.options, page: pages.options, loading: optionsLoading, error: optionsError })}
    </main>`;
    const equityRunsFiltered = filterRuns(equityRuns, filters.equity || 'all').slice().sort((a, b) => String(b.date || '').localeCompare(String(a.date || '')));
    const optionsRunsFiltered = filterRuns(optionRuns, filters.options || 'all').slice().sort((a, b) => String(b.date || '').localeCompare(String(a.date || '')));
    return {
        html,
        selectedDates: {
            equity: equityRunsFiltered.some(run => run.date === selectedDates.equity) ? selectedDates.equity : equityRunsFiltered[0]?.date || null,
            options: optionsRunsFiltered.some(run => run.date === selectedDates.options) ? selectedDates.options : optionsRunsFiltered[0]?.date || null,
        },
        pages: {
            equity: Math.min(Math.max(1, Number(pages.equity) || 1), Math.max(1, Math.ceil(equityRunsFiltered.length / RUNS_PER_PAGE))),
            options: Math.min(Math.max(1, Number(pages.options) || 1), Math.max(1, Math.ceil(optionsRunsFiltered.length / RUNS_PER_PAGE))),
        },
    };
}
