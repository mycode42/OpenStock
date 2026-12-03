import { apiRequest } from '../api.js';
import { escapeHtml } from '../escape.js';
import { formatLocalDateTime } from '../formatting.js';

// Read-only status of the scheduled data jobs: the ThetaData history pipeline and the cron logs.
// The research view replaces its DOM on each refresh, so the panel mounts again each time and reloads itself.
const REFRESH_MS = 60_000;
const PHASE_LABELS = {
    not_started: 'Not started',
    eod_recent: 'Last 20 sessions',
    eod: 'Full EOD archive',
    opening: 'Opening archive',
    complete: 'Complete',
};

let host = null;
let timer = null;
// The last good render, so a remount or a failed refresh never blanks the panel.
let lastHtml = '';
let lastStatus = null;
let thetaDialog = null;
// Job names the user has expanded.
const openLogs = new Set();
const boundHosts = new WeakSet();

function bytes(value) {
    if (value < 1024) return `${value} B`;
    if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
    return `${(value / 1024 / 1024).toFixed(1)} MB`;
}

function stamp(value) {
    return value ? escapeHtml(formatLocalDateTime(value)) : '—';
}

function thetaBlock(theta) {
    const total = theta.symbols || 0;
    const action = theta.action
        ? `<p class="data-status-action"><strong>${escapeHtml(theta.action)}</strong></p>`
        : '';
    const error = theta.last_error
        ? `<p class="data-status-error">Last error: ${escapeHtml(theta.last_error)}</p>`
        : '';
    const notice = theta.notify_pending
        ? '<p class="data-status-error">The completion message did not reach Telegram. It will be retried on the next run.</p>'
        : '';
    const setup = !theta.key_present && theta.phase !== 'complete'
        ? '<div class="theta-key-setup"><p>Older option history needs an optional ThetaData subscription. Alpaca keeps adding recent history automatically.</p><button type="button" class="btn btn-secondary" data-theta-configure>Add optional ThetaData key</button></div>'
        : '';
    return `
        <h3>ThetaData history backfill</h3>
        <p>Phase: <strong>${escapeHtml(PHASE_LABELS[theta.phase] || theta.phase)}</strong>${theta.end_date ? ` · archives through ${escapeHtml(theta.end_date)}` : ''} · updated ${stamp(theta.updated_at)}</p>
        <table class="data-status-table">
            <tbody>
                <tr><th>Last 20 sessions for all symbols</th><td>${stamp(theta.recent_pass_complete_at)}</td></tr>
                <tr><th>EOD archives complete</th><td>${theta.eod_complete} of ${total}</td></tr>
                <tr><th>Opening archives complete</th><td>${theta.opening_complete} of ${total}</td></tr>
                <tr><th>Finished</th><td>${stamp(theta.completed_at)}</td></tr>
                <tr><th>THETA_DATA_API_KEY in .env</th><td>${theta.key_present ? 'present' : 'absent'}</td></tr>
            </tbody>
        </table>
        ${action}${error}${notice}${setup}`;
}

function alpacaHistoryBlock(history) {
    if (!history) return '';
    const line = !history.credentials_present
        ? 'Waiting for the Dashboard Alpaca key and secret. Add them to .env to start the read-only history download.'
        : history.last_error
            ? `The latest history run needs attention: ${history.last_error}`
            : history.last_run_at
                ? `Dashboard keys are ready. Last run ${stamp(history.last_run_at)}; the history refreshes after market close on weekdays.`
                : 'Dashboard keys are ready. The first history download starts with Algo Trader setup, then refreshes after market close on weekdays.';
    return `<section class="alpaca-history-status"><h3>Alpaca research history</h3><p>${escapeHtml(line)}</p></section>`;
}

function dismissThetaDialog() {
    try { localStorage.setItem('openstock-theta-key-prompt-dismissed', '1'); } catch { /* Storage can be disabled. */ }
    if (thetaDialog?.open) thetaDialog.close();
}

function createThetaDialog() {
    if (thetaDialog?.isConnected) return thetaDialog;
    thetaDialog = document.createElement('dialog');
    thetaDialog.className = 'theta-key-dialog';
    thetaDialog.setAttribute('aria-labelledby', 'theta-key-title');
    thetaDialog.innerHTML = `
        <form method="dialog" class="theta-key-dialog-card" data-theta-form>
            <button type="button" class="theta-key-close" data-theta-dismiss aria-label="Close ThetaData setup">×</button>
            <p class="theta-key-eyebrow">OPTIONS HISTORY · OPTIONAL</p>
            <h2 id="theta-key-title">Fill in older options history</h2>
            <p>ThetaData can add historical option chains for research. An active ThetaData subscription is required. Alpaca will keep capturing recent history without it.</p>
            <label for="theta-key-input">ThetaData API key</label>
            <input id="theta-key-input" name="api_key" type="password" autocomplete="off" spellcheck="false" required maxlength="1024">
            <p class="theta-key-error" role="alert" hidden></p>
            <div class="theta-key-actions">
                <button type="button" class="btn btn-secondary" data-theta-dismiss>Maybe later</button>
                <button type="submit" class="btn btn-primary" data-theta-save>Save and start history</button>
            </div>
            <small>The key is saved in your private .env file. This only starts a research history download; it does not change a strategy or place orders.</small>
        </form>`;
    document.body.append(thetaDialog);
    thetaDialog.addEventListener('click', event => {
        if (event.target === thetaDialog) dismissThetaDialog();
        if (event.target.closest('[data-theta-dismiss]')) dismissThetaDialog();
    });
    thetaDialog.addEventListener('cancel', dismissThetaDialog);
    thetaDialog.querySelector('[data-theta-form]').addEventListener('submit', async event => {
        event.preventDefault();
        const form = event.currentTarget;
        const input = form.querySelector('[name="api_key"]');
        const error = form.querySelector('.theta-key-error');
        const save = form.querySelector('[data-theta-save]');
        const key = String(input.value || '').trim();
        if (!key) {
            error.textContent = 'Enter your ThetaData API key.';
            error.hidden = false;
            return;
        }
        error.hidden = true;
        save.disabled = true;
        save.textContent = 'Saving…';
        const result = await apiRequest('/algo-trader/research/theta-key', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ api_key: key }),
        }, message => {
            error.textContent = message;
            error.hidden = false;
        });
        save.disabled = false;
        save.textContent = 'Save and start history';
        if (!result?.saved) return;
        input.value = '';
        try { localStorage.setItem('openstock-theta-key-prompt-dismissed', '1'); } catch { /* Storage can be disabled. */ }
        thetaDialog.close();
        await load();
        if (!result.scheduled && host?.isConnected) {
            host.insertAdjacentHTML('afterbegin', '<p class="theta-key-pending">Key saved. The history job will start when the Algo Trader scheduler is available.</p>');
        }
    });
    return thetaDialog;
}

function maybePromptTheta(status) {
    const theta = status?.theta;
    if (status?.demo_mode || !theta || theta.key_present || theta.phase === 'complete') return;
    try { if (localStorage.getItem('openstock-theta-key-prompt-dismissed')) return; } catch { /* Storage can be disabled. */ }
    const dialog = createThetaDialog();
    if (!dialog.open) dialog.showModal();
}

function logRow(log, open) {
    const failed = Boolean(log.last_error);
    const detail = open ? `
        <dl class="data-status-log-detail">
            <div><dt>Size</dt><dd>${escapeHtml(bytes(log.size_bytes))}</dd></div>
            <div><dt>Last written</dt><dd>${stamp(log.modified_at)}</dd></div>
            ${failed ? `<div><dt>Last error</dt><dd class="data-status-error">${escapeHtml(log.last_error)}</dd></div>` : ''}
            ${log.last_line ? `<div><dt>Last line</dt><dd>${escapeHtml(log.last_line)}</dd></div>` : ''}
        </dl>` : '';
    return `
        <li class="data-status-log-item">
            <button type="button" class="data-status-log-button" data-log-toggle="${escapeHtml(log.name)}" aria-expanded="${open}">
                <span class="data-status-log-name ${failed ? 'data-status-error' : ''}">${escapeHtml(log.name)}</span>
                <span class="data-status-log-time">${stamp(log.modified_at)}</span>
                <span class="data-status-log-caret" aria-hidden="true">${open ? '▴' : '▾'}</span>
            </button>${detail}
        </li>`;
}

function logsBlock(logs, openLogs) {
    if (!logs.length) return '<p>No job logs yet.</p>';
    return `
        <h3>Scheduled job logs</h3>
        <p class="data-status-log-hint">Tap a job for details.</p>
        <ul class="data-status-logs">${logs.map(log => logRow(log, openLogs.has(log.name))).join('')}</ul>`;
}

export function renderDataStatus(status, openLogs = new Set()) {
    const logs = status.logs || [];
    if (status.demo_mode && !logs.length) return '<p>Scheduled data jobs are not run in demo mode.</p>';
    const alpaca = alpacaHistoryBlock(status.alpaca_history);
    const theta = status.theta ? thetaBlock(status.theta) : '';
    const sample = status.demo_mode ? '<p class="data-status-log-hint">Sample job logs for the demo.</p>' : '';
    return `${alpaca}${theta}${sample}${logsBlock(logs, openLogs)}`;
}

function paint(status) {
    lastStatus = status;
    const html = renderDataStatus(status, openLogs);
    if (html === lastHtml) return;
    lastHtml = html;
    host.innerHTML = html;
    host.querySelector('[data-theta-configure]')?.addEventListener('click', () => createThetaDialog().showModal());
}

async function load() {
    const status = await apiRequest('/algo-trader/research/data-status', {}, message => {
        // Keep the last good status on screen; only show the error if there is nothing to keep.
        if (host?.isConnected && !lastHtml) host.innerHTML = `<p class="data-status-error">${escapeHtml(message)}</p>`;
    });
    if (!status || !host?.isConnected) return;
    paint(status);
    maybePromptTheta(status);
}

export function mountDataStatus(element) {
    host = element;
    if (!boundHosts.has(element)) {
        boundHosts.add(element);
        // Tapping a job toggles its details. The open set survives the 60-second refresh.
        element.addEventListener('click', event => {
            const button = event.target.closest('[data-log-toggle]');
            if (!button || !element.contains(button) || !lastStatus) return;
            const name = button.dataset.logToggle;
            if (openLogs.has(name)) openLogs.delete(name);
            else openLogs.add(name);
            host = element;
            paint(lastStatus);
        });
    }
    host.innerHTML = lastHtml || '<p class="data-status-loading">Loading scheduled job status…</p>';
    load();
    if (!timer) {
        timer = setInterval(() => {
            if (host?.isConnected) load();
        }, REFRESH_MS);
    }
}
