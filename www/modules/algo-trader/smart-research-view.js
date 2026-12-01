import { escapeHtml } from '../escape.js';
import { dateTime, classForReturn } from './format.js';
import { renderAccountSwitch } from './account-view.js';

function usd(value, digits = 0) {
    if (!Number.isFinite(Number(value))) return '—';
    return `$${Number(value).toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits })}`;
}

function signedUsd(value) {
    if (!Number.isFinite(Number(value))) return '—';
    const number = Number(value);
    return `${number < 0 ? '−' : '+'}$${Math.abs(number).toLocaleString('en-US', { maximumFractionDigits: 0 })}`;
}

function pct(value, digits = 2) {
    if (!Number.isFinite(Number(value))) return '—';
    const number = Number(value);
    return `${Math.abs(number) <= 1 ? (number * 100).toFixed(digits) : number.toFixed(digits)}%`;
}

function renderRules(settings = {}) {
    const rules = [
        ['Universe', `${(settings.universe || []).join(', ') || 'SPCX'} only`],
        ['Reference', settings.reference_high || 'Highest high of previous 20 completed sessions'],
        ['Entry', `${Number(settings.entry_drawdown_min_pct).toFixed(1)}–${Number(settings.entry_drawdown_max_pct).toFixed(1)}% below H20, in the lower half of the session range`],
        ['Confidence', `50% at $${settings.confidence_anchor_1_price}, rising to 100% at $${settings.confidence_anchor_2_price}; values scale with H20`],
        ['Cycle budget', `${settings.minimum_cycle_deployment_pct}–${settings.maximum_cycle_deployment_pct}% of free cash, retaining a ${settings.cash_reserve_pct}% reserve`],
        ['Add rule', `At the next valid H20 signal, add when price is ${settings.add_drop_from_last_buy_pct}% below the last buy fill; no session wait`],
        ['Profit taking', `${settings.sideways_trim_fraction_pct}% at +${settings.sideways_trim_profit_pct}%; sell all at +${settings.full_exit_profit_pct}%`],
        ['After wins', settings.post_win_size_throttle ? 'Dynamic size throttle enabled' : 'No post-win size throttle'],
        ['Quote gate', `Skip buys when the spread exceeds ${settings.max_quote_spread_pct}% or the ask is more than 25 bp above the signal close`],
        ['Execution', `${settings.execution || 'Limit orders only'} · ${settings.schedule || ''}`],
    ];
    return `<div class="smart-research-rules">${rules.map(([label, value]) => `<div><span>${escapeHtml(label)}</span><strong>${escapeHtml(value)}</strong></div>`).join('')}</div>`;
}

function renderReplay(replay) {
    if (!replay) return '<p class="algo-empty">Historical replay summary is not available.</p>';
    const open = replay.open_position_at_end || {};
    const stats = [
        ['Period', `${replay.period?.start || '—'} to ${replay.period?.end || '—'} · ${replay.period?.sessions ?? '—'} sessions`],
        ['Start / end equity', `${usd(replay.starting_equity_usd)} → ${usd(replay.ending_equity_usd)}`],
        ['Return', pct(replay.net_return_pct)],
        ['Maximum drawdown', pct(replay.max_mark_to_market_drawdown_pct)],
        ['Closed cycles', replay.closed_positions ?? '—'],
        ['Estimated fees', usd(replay.estimated_fees_usd, 2)],
        ['Open at end', `${open.shares ?? '—'} shares · ${signedUsd(open.estimated_liquidation_pnl_usd)} estimated liquidation P/L`],
    ];
    const limitations = (replay.limitations || []).map(item => `<li>${escapeHtml(item)}</li>`).join('');
    return `<div class="smart-research-replay-grid">${stats.map(([label, value]) => `<div><span>${escapeHtml(label)}</span><strong class="${label === 'Return' ? classForReturn(replay.net_return_pct) : label === 'Open at end' ? classForReturn(open.estimated_liquidation_pnl_usd) : ''}">${escapeHtml(value)}</strong></div>`).join('')}</div>
        <p class="algo-research-note">${escapeHtml(replay.data_source || '')}. Historical replay is an in-sample estimate, not a live paper result. It predates the immediate add rule and extended-hours trading shown above, so its results do not model the active rules.</p>
        ${limitations ? `<details class="smart-research-limitations"><summary>Replay limits</summary><ul>${limitations}</ul></details>` : ''}`;
}

function renderDecisionHistory(history = []) {
    const rows = history.slice(0, 12).map(item => `<tr>
        <td>${escapeHtml(dateTime(item.created_at || item.date))}</td>
        <td>${escapeHtml(item.state || '—')}</td>
        <td>${escapeHtml(item.result || item.reason || '—')}</td>
        <td>${item.order ? `${escapeHtml(item.order.side || '')} ${escapeHtml(item.order.qty || '')} @ ${escapeHtml(item.order.limit_price || '—')}` : '—'}</td>
    </tr>`).join('');
    return rows ? `<div class="smart-research-table-wrap"><table class="lab-table"><thead><tr><th>Time</th><th>State</th><th>Signal</th><th>Paper order</th></tr></thead><tbody>${rows}</tbody></table></div>` : '<p class="algo-empty">No Smart scans have been recorded yet.</p>';
}

export function renderSmartResearchPage({ snapshot, loading, error }) {
    const researchSwitch = renderAccountSwitch({ active: 'smart', ariaLabel: 'Research view', attribute: 'data-research-mode', options: [['equity', 'Equity'], ['smart', 'Smart']] });
    if (!snapshot) {
        return `<main class="algo-page algo-research-page smart-research-page"><header class="algo-page-header"><div><div class="algo-breadcrumb">SYSTEMS <span>/</span> RESEARCH ARCHIVE</div><h1>Research</h1>${researchSwitch}<p>Smart pullback research and paper execution history.</p></div></header>
            <section class="card algo-connection-card"><div class="algo-loading-mark" aria-hidden="true"><span></span><span></span><span></span></div><strong>${loading ? 'Loading Smart research…' : 'Smart research unavailable'}</strong><p>${escapeHtml(error || 'Loading the candidate and its research record.')}</p><button type="button" class="btn btn-secondary" data-smart-research-retry>Retry</button></section></main>`;
    }
    const settings = snapshot.settings || {};
    const replay = snapshot.strategy_research || {};
    const history = snapshot.research?.history || [];
    const accountMode = snapshot.demo_mode ? 'DEMO' : String(snapshot.account?.mode || 'paper').toUpperCase();
    return `<main class="algo-page algo-research-page smart-research-page">
        <header class="algo-page-header"><div><div class="algo-breadcrumb">SYSTEMS <span>/</span> RESEARCH ARCHIVE</div><h1>Research</h1>${researchSwitch}</div><div class="algo-header-status"><span class="algo-demo-tag"><i></i> ${escapeHtml(accountMode)} ACCOUNT</span><a class="btn btn-secondary" href="#/algo-trader?account=smart">Smart account</a></div></header>
        ${snapshot.demo_mode ? '<section class="algo-demo-notice"><span class="algo-notice-mark">i</span><p>Example data only. Demo mode never contacts the broker or submits orders.</p></section>' : ''}
        <section class="card algo-panel"><div class="algo-section-heading"><div><span class="algo-eyebrow">ACTIVE CANDIDATE</span><h2>Rules used by Smart Mode</h2><p>Entry signals and profit exits are checked each minute from 04:00 to 20:00 ET; entry decisions use completed 5-minute bars.</p></div></div>${renderRules(settings)}</section>
        <section class="card algo-panel"><div class="algo-section-heading"><div><span class="algo-eyebrow">HISTORICAL REPLAY</span><h2>Candidate results</h2><p>Position-level replay of the no-throttle sizing choice.</p></div></div>${renderReplay(replay)}</section>
        <section class="card algo-panel"><div class="algo-section-heading"><div><span class="algo-eyebrow">PAPER DECISIONS</span><h2>Recent Smart scans</h2><p>Latest signals and limit orders recorded by the Smart runner · refreshes every 15 seconds.</p></div></div>${renderDecisionHistory(history)}</section>
    </main>`;
}
