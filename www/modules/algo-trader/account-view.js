import { escapeHtml } from '../escape.js';
import { shimmerLine } from '../skeletons.js?shimmer=1';
import { money, signedMoney, signedPercent, dateTime, timeOnly, classForReturn, statusClass, activityIcon } from './format.js';
import { RANGES, localTimeZone, renderChart, sparklinePath } from './equity-chart.js?life-pl=1&sparkline-1d=1';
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
    const stats = Array.from({ length: 4 }, () => `<div class="algo-loading-stat">${shimmerLine('algo-loading-label')}${shimmerLine('algo-loading-value')}</div>`).join('');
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

export function renderAccountPage({ mode, snapshot, settings, range, activityPage, charts, historyLoading = false, historyError = '' }) {
    const isSmart = mode === 'smart';
    const account = snapshot.account || {};
    const demoMode = snapshot.demo_mode === true;
    const performance = snapshot.performance || {};
    const metrics = performance.metrics || {};
    const history = performance.history || [];
    const activities = snapshot.activity || [];
    const activityPageCount = Math.max(1, Math.ceil(activities.length / ACTIVITY_PAGE_SIZE));
    activityPage = Math.min(activityPage, activityPageCount - 1);
    const activityStart = activityPage * ACTIVITY_PAGE_SIZE;
    const visibleActivities = activities.slice(activityStart, activityStart + ACTIVITY_PAGE_SIZE);
    const latestSnapshot = performance.latest_snapshot || history[history.length - 1];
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
            <article class="algo-kpi"><div class="algo-kpi-label">${isSmart ? 'OPEN POSITIONS' : 'EQUITY OPEN POSITIONS'}</div><strong>${latestSnapshot?.position_count ?? '—'}</strong><div class="algo-kpi-foot"><span>Active strategies</span><span>${account.active_strategies?.length ?? 0}</span></div></article>
        </section>

        <section class="algo-primary-grid">
            <article class="card algo-panel algo-chart-panel" data-chart-readout>
                <div class="algo-section-heading algo-chart-heading"><div><span class="algo-eyebrow">ACCOUNT PERFORMANCE</span><h2>Equity history</h2><p>Recorded paper-account equity · USD</p></div><div class="algo-chart-summary"><strong data-chart-value data-default-chart-value="${money(metrics.equity)}">${money(metrics.equity)}</strong><span data-chart-change data-default-chart-change="${signedPercent(metrics.total_return_pct)}" data-default-chart-change-class="${classForReturn(metrics.total_return_pct)}" class="${classForReturn(metrics.total_return_pct)}">${signedPercent(metrics.total_return_pct)}</span></div></div>
                <div class="algo-range-controls" role="group" aria-label="Chart time range">${RANGES.map(value => `<button type="button" class="algo-range-btn ${range === value ? 'active' : ''}" data-range="${value}" aria-pressed="${range === value}">${value}</button>`).join('')}</div>
                <div class="algo-chart-wrap">${historyContent}</div>
                <div class="algo-chart-legend"><span><i></i> Account equity</span><span>Times: ${escapeHtml(localTimeZone())}</span></div>
            </article>

            <article class="card algo-panel algo-strategy-panel">
                <div class="algo-section-heading"><div><span class="algo-eyebrow">COORDINATOR</span><h2>${escapeHtml(regimeLabel)}</h2></div><span class="algo-state-pill"><i></i> ${escapeHtml(coordinatorStatusLabel)}</span></div>
                <div class="algo-strategy-score"><div class="algo-score-ring"><span>${account.active_strategies?.length ?? 0}</span><small>/strats</small></div><div><strong>${escapeHtml(strategyListLabel)}</strong><span>${isSmart ? escapeHtml(strategyScope) : strategyScope}</span></div></div>
                <div class="algo-active-strategy-list">${(account.active_strategies || []).map(strategy => `<span>${escapeHtml(strategy)}</span>`).join('') || `<span class="algo-muted-text">${escapeHtml(noStrategiesMessage)}</span>`}</div>
                ${isSmart ? renderSmartRules(settings) : ''}
                <div class="algo-strategy-list"><div><span>Last scan</span><strong>${escapeHtml(dateTime(account.last_scan_at))}</strong></div><div><span>Account mode</span><strong>${demoMode ? 'Simulated demo' : `Alpaca ${isSmart ? 'Smart ' : ''}paper`}</strong></div><div><span>Sharpe ratio</span><strong>${metrics.sharpe_ratio === null ? '—' : metrics.sharpe_ratio.toFixed(2)} <small>${demoMode ? 'sample series' : 'snapshot based'}</small></strong></div></div>
            </article>
        </section>

        ${renderStrategyPerformance(snapshot.strategy_performance, false, settings, demoMode, { smart: isSmart })}

        ${demoMode ? '<section class="algo-demo-notice"><span class="algo-notice-mark">i</span><p><strong>Setup required.</strong> Connect Alpaca and the Algo Trader service to load real account history and edit strategy settings.</p></section>' : ''}

        <section class="algo-secondary-grid algo-secondary-grid-equity">
            <article class="card algo-panel algo-activity-panel">
                <div class="algo-section-heading"><div><span class="algo-eyebrow">${isSmart ? 'SMART ENGINE &amp; JOURNAL' : 'EQUITY, OPTIONS &amp; JOURNAL'}</span><h2>Latest activity</h2></div><span class="algo-feed-label"><i></i> ${demoMode ? 'SIMULATED' : 'REFRESHING'}</span></div>
                ${activities.length ? `<ol class="algo-activity-list">${visibleActivities.map(item => `<li class="algo-activity-item"><span class="algo-activity-icon ${escapeHtml(item.kind)}" aria-hidden="true">${activityIcon(item.kind)}</span><div class="algo-activity-content"><div class="algo-activity-title"><strong>${escapeHtml(item.title)}</strong><time>${escapeHtml(timeOnly(item.at))}</time></div><p>${escapeHtml(item.detail || '')}</p><span class="algo-activity-tag ${statusClass(item.status)}">${escapeHtml(item.status || item.kind)}</span></div></li>`).join('')}</ol><div class="journal-pagination algo-activity-pagination"><span>Showing ${activityStart + 1}–${Math.min(activityStart + visibleActivities.length, activities.length)} of ${activities.length} entries · ${ACTIVITY_PAGE_SIZE} per page</span>${activityPageCount > 1 ? `<div class="journal-pagination-actions"><button type="button" class="btn btn-secondary" data-activity-page="${activityPage - 1}" ${activityPage === 0 ? 'disabled' : ''} aria-label="Previous activity page">Previous</button><span>Page ${activityPage + 1} of ${activityPageCount}</span><button type="button" class="btn btn-secondary" data-activity-page="${activityPage + 1}" ${activityPage >= activityPageCount - 1 ? 'disabled' : ''} aria-label="Next activity page">Next</button></div>` : ''}</div>` : '<div class="algo-empty">No recent scans, signals or order journal entries are available.</div>'}
                <div class="algo-view-more"><span>${demoMode ? 'All entries shown here are simulated' : 'Entries are read from the Algo state and trade journal'}</span><span aria-hidden="true">↻</span></div>
            </article>
        </section>

    </main>`;
    return { html, activityPage };
}
