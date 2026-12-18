import { apiRequest } from './api.js';
import { renderAccountLoading, renderAccountPage } from './algo-trader/account-view.js?v=3.5.3&progressive-history=1&config-removed=3&life-pl=1&loading-mark=1&smart-pullback=1&page-skeleton=2&smart-positions=3&smart-stock-charts=3&smart-candidates=8&candidate-markers=1&yfinance-bars=1&live-setting-review=1&mobile-pair-review=1&growth-curve=1&demo-daily-checks=1&sgov-history=1';
import { renderResearchPage } from './algo-trader/research-view.js?v=3.5.3&research-control=3&loading-mark=1&combined-equity-options=1';
import { renderSmartResearchPage } from './algo-trader/smart-research-view.js?candidate=4&smart-cash=1';
import { mountResearchLab } from './algo-trader/research-lab.js?v=3.5.3&equity-runs=30';
import { mountDataStatus } from './algo-trader/data-status.js?v=3.5.3&demo-samples=3&theta-key=1';
import { renderMomentumPage } from './algo-trader/momentum-view.js?v=3.5.3&momentum=4&life-pl=1&loading-mark=1&page-skeleton=1';
import { shimmerLine } from './skeletons.js?shimmer=1';

export function createAlgoTrader({ request, charts }) {
    const host = document.getElementById('page-algo-trader');
    const researchHost = document.getElementById('page-algo-research');
    const snapshots = { equity: null, options: null };
    // The Smart account was called "options" until it was renamed. Old links and bookmarks keep working.
    const LEGACY_ACCOUNT_KEYS = { options: 'smart' };
    const accountKey = value => LEGACY_ACCOUNT_KEYS[String(value || '').trim()] || String(value || '').trim();
    const errors = { equity: '', smart: '', options: '' };
    const loadingAccounts = new Set();
    const requestInFlight = new Set();
    const historyInFlight = new Set();
    const historyLoaded = new Set();
    const historyLoadedThrough = {};
    const historyErrors = {};
    const smartStockCharts = { SPCX: null, ANT: null };
    const smartStockChartCache = new Map();
    const smartStockChartLoadingRanges = new Set();
    let smartStockChartRange = '1M';
    const smartPair = { entry: null, exit: null, checking: false, result: null, error: '', applying: false, applyError: '' };
    const hashQuery = new URLSearchParams(window.location.hash.split('?')[1] || '');
    const urlAccount = accountKey(new URLSearchParams(window.location.search).get('account') || hashQuery.get('account'));
    let accountMode = ['equity', 'smart', 'momentum'].includes(urlAccount) ? urlAccount : 'equity';
    // The momentum paper book has its own read-only view: its payload and loading state.
    const momentum = { payload: null, loading: false, error: '' };
    let researchMode = ['smart'].includes(hashQuery.get('account') || hashQuery.get('mode')) ? 'smart' : 'equity';
    let researchLabMode = 'equity';
    let optionsResearchArchive = null;
    let optionsArchiveLoaded = false;
    const smartResearch = { snapshot: null, loading: false, error: '' };
    let range = '1D';
    const researchFilters = { equity: 'all', options: 'all' };
    const selectedRunDates = { equity: null, options: null };
    const researchPages = { equity: 1, options: 1 };
    const ACCOUNT_TIMEOUT_MS = 45_000;
    let activityPage = 0;
    let pollTimer = null;
    let forceAccountSkeleton = false;
    let forceResearchSkeleton = false;
    let detachedResearchLab = null;

    function renderResearchLoading() {
        forceResearchSkeleton = true;
        if (!researchHost) return;
        const mountedLab = researchHost.querySelector('#research-lab-host');
        if (mountedLab) detachedResearchLab = mountedLab;
        const bars = count => Array.from({ length: count }, () => shimmerLine()).join('');
        researchHost.setAttribute('aria-busy', 'true');
        researchHost.renderedHtml = null;
        researchHost.innerHTML = `<main class="algo-page algo-research-page algo-research-loading" aria-busy="true">
            <header class="algo-page-header"><div><div class="algo-breadcrumb">SYSTEMS <span>/</span> RESEARCH ARCHIVE</div><h1>Research</h1>${shimmerLine('research-skeleton-subtitle')}</div><div class="algo-header-status">${shimmerLine('research-skeleton-status')}</div></header>
            <section class="algo-research-skeleton-overview" aria-hidden="true"><div class="research-skeleton-summary">${bars(3)}</div></section>
            <section class="algo-research-skeleton-grid" aria-hidden="true">
                <article class="card algo-panel research-skeleton-panel"><div class="research-skeleton-panel-heading">${shimmerLine('research-skeleton-heading')}${shimmerLine('research-skeleton-short')}</div><div class="research-skeleton-fields">${bars(6)}</div><div class="research-skeleton-actions">${shimmerLine('research-skeleton-button')}${shimmerLine('research-skeleton-button')}</div></article>
                <article class="card algo-panel research-skeleton-panel"><div class="research-skeleton-panel-heading">${shimmerLine('research-skeleton-heading')}${shimmerLine('research-skeleton-short')}</div><div class="research-skeleton-table">${Array.from({ length: 6 }, () => `<div class="research-skeleton-row">${bars(4)}</div>`).join('')}</div></article>
                <article class="card algo-panel research-skeleton-panel"><div class="research-skeleton-panel-heading">${shimmerLine('research-skeleton-heading')}</div><div class="research-skeleton-table">${Array.from({ length: 4 }, () => `<div class="research-skeleton-row">${bars(4)}</div>`).join('')}</div></article>
            </section>
        </main>`;
    }

    function render() {
        if (!host) return;
        if (forceAccountSkeleton) {
            host.setAttribute('aria-busy', 'true');
            host.innerHTML = renderAccountLoading({ mode: accountMode, loading: true, error: '' });
            return;
        }
        host.removeAttribute('aria-busy');
        if (accountMode === 'momentum') {
            host.innerHTML = renderMomentumPage({ payload: momentum.payload, range, charts, loading: momentum.loading, error: momentum.error });
            charts.attachInteractiveLineCharts(host);
            return;
        }
        const snapshot = snapshots[accountMode];
        if (!snapshot) {
            host.innerHTML = renderAccountLoading({ mode: accountMode, loading: loadingAccounts.has(accountMode), error: errors[accountMode] });
            return;
        }
        const settings = snapshot.settings || {};
        const page = renderAccountPage({
            mode: accountMode,
            snapshot,
            settings,
            range,
            activityPage,
            charts,
            historyLoading: ['equity', 'smart'].includes(accountMode) && !historyLoaded.has(accountMode) && !historyErrors[accountMode],
            historyError: historyLoaded.has(accountMode) ? '' : historyErrors[accountMode],
            stockCharts: smartStockCharts,
            stockChartsLoading: smartStockChartLoadingRanges.has(smartStockChartRange),
            stockChartRange: smartStockChartRange,
            smartPair,
        });
        activityPage = page.activityPage;
        host.innerHTML = page.html;
        charts.attachInteractiveLineCharts(host);
    }


    function renderResearch() {
        if (!researchHost) return;
        if (forceResearchSkeleton) {
            if (!researchHost.querySelector('.algo-research-loading')) renderResearchLoading();
            return;
        }
        researchHost.removeAttribute('aria-busy');
        if (researchMode === 'smart') {
            const mountedLab = researchHost.querySelector('#research-lab-host');
            if (['equity', 'options'].includes(mountedLab?.dataset.account)) researchLabMode = mountedLab.dataset.account;
            const html = renderSmartResearchPage({
                snapshot: smartResearch.snapshot,
                loading: smartResearch.loading,
                error: smartResearch.error,
            });
            if (researchHost.renderedHtml === html && researchHost.querySelector('.algo-research-page')) return;
            researchHost.innerHTML = html;
            researchHost.renderedHtml = html;
            return;
        }
        const view = renderResearchPage({
            snapshot: snapshots.equity,
            optionsArchive: optionsResearchArchive,
            filters: researchFilters,
            selectedDates: selectedRunDates,
            pages: researchPages,
            loading: loadingAccounts.has('equity') && !snapshots.equity,
            optionsLoading: loadingAccounts.has('options') && !optionsResearchArchive,
            error: errors.equity,
            optionsError: errors.options,
        });
        Object.assign(selectedRunDates, view.selectedDates);
        Object.assign(researchPages, view.pages);
        // Same markup as the last render: leave the DOM alone, so nothing flickers on the 15-second refresh.
        // The router replaces the host with its loading placeholder on navigation, so repaint when our markup is gone.
        if (researchHost.renderedHtml === view.html && researchHost.querySelector('.algo-research-page')) return;
        // The lab keeps its DOM node across the archive refresh, so typed values and the live log survive.
        const existingLab = researchHost.querySelector('#research-lab-host') || detachedResearchLab;
        detachedResearchLab = null;
        if (['equity', 'options'].includes(existingLab?.dataset.account)) researchLabMode = existingLab.dataset.account;
        const scroll = window.scrollY;
        researchHost.innerHTML = view.html;
        researchHost.renderedHtml = view.html;
        const statusHost = researchHost.querySelector('#research-data-status');
        if (statusHost) mountDataStatus(statusHost);
        const slot = researchHost.querySelector('#research-lab-slot');
        const lab = existingLab || Object.assign(document.createElement('div'), { id: 'research-lab-host' });
        if (slot) {
            slot.replaceWith(lab);
            mountResearchLab(lab, researchLabMode);
        }
        // Restore only after the lab is back in place: while it is missing the page is shorter, and the browser clamps the scroll.
        window.scrollTo(0, scroll);
    }

    async function loadAccount(mode, { silent = false, loadHistory = false } = {}) {
        if (document.hidden) return;
        if (requestInFlight.has(mode)) return;
        requestInFlight.add(mode);
        if (!snapshots[mode] && !silent) loadingAccounts.add(mode);
        if (loadingAccounts.has(mode) && mode === accountMode) render();
        if (loadingAccounts.has(mode) && mode === researchMode) renderResearch();
        // A stalled response must not hold the in-flight guard forever: the timeout ends the request and clears the loading state.
        const requestPath = ['equity', 'smart'].includes(mode) ? `/algo-trader?account=${mode}&include_history=0` : `/algo-trader?account=${mode}`;
        let requestError = '';
        let data = await request(requestPath, { signal: AbortSignal.timeout(ACCOUNT_TIMEOUT_MS) }, message => {
            requestError = String(message || '');
        });
        requestInFlight.delete(mode);
        loadingAccounts.delete(mode);
        if (!data) {
            if (!snapshots[mode]) errors[mode] = requestError || 'Check that OpenStock can read this paper account and its Algo Trader data.';
            if (mode === accountMode) { forceAccountSkeleton = false; render(); }
            if (mode === researchMode) renderResearch();
            return;
        }
        const existingHistory = snapshots[mode]?.performance?.history;
        if (['equity', 'smart'].includes(mode) && !data.performance?.history?.length && Array.isArray(existingHistory) && existingHistory.length) {
            data = { ...data, performance: { ...data.performance, history: existingHistory } };
        }
        if (mode === 'smart' && !['smart', 'options'].includes(data.account_type)) {
            snapshots.options = null;
            errors[mode] = 'OpenStock returned Equity data for this Smart request. The running API needs the Smart Account route enabled.';
            if (mode === accountMode) { forceAccountSkeleton = false; render(); }
            if (mode === researchMode) renderResearch();
            return;
        }
        const previous = snapshots[mode];
        const previousError = errors[mode];
        snapshots[mode] = data;
        errors[mode] = '';
        if (mode === accountMode) { forceAccountSkeleton = false; render(); }
        if (!previous && ['equity', 'smart'].includes(mode) && data.strategy_performance?.status === 'partial') {
            window.setTimeout(() => {
                if (!document.hidden) void loadAccount(mode, { silent: true, loadHistory: true });
            }, 1500);
        }
        if (mode === 'smart' && mode === accountMode) void loadSmartStockCharts();
        // The research page reads only the research archive and the demo flag, so repaint only when those change.
        const researchChanged = !previous || previous.demo_mode !== data.demo_mode
            || JSON.stringify(previous.research) !== JSON.stringify(data.research) || previousError !== '';
        if (mode === researchMode && researchChanged) renderResearch();
        if (loadHistory && ['equity', 'smart'].includes(mode)) {
            const latestAt = data.performance?.latest_snapshot?.timestamp || '';
            const refresh = historyLoaded.has(mode) && latestAt > (historyLoadedThrough[mode] || '');
            const initial = !historyLoaded.has(mode);
            if (refresh || initial) window.requestAnimationFrame(() => { void loadPerformanceHistory(mode, { refresh }); });
        }
    }

    async function loadPerformanceHistory(mode, { refresh = false } = {}) {
        if (!['equity', 'smart'].includes(mode) || (historyLoaded.has(mode) && !refresh) || historyInFlight.has(mode)) return;
        historyInFlight.add(mode);
        historyErrors[mode] = '';
        if (mode === accountMode) render();
        let payload = null;
        try {
            payload = await request('/algo-trader/performance-history?account=' + encodeURIComponent(mode), { signal: AbortSignal.timeout(ACCOUNT_TIMEOUT_MS) }, () => {});
        } catch { /* The summary remains usable if chart history is temporarily unavailable. */ }
        historyInFlight.delete(mode);
        if (!Array.isArray(payload?.history)) {
            if (!historyLoaded.has(mode)) historyErrors[mode] = 'Equity history could not be loaded. The account summary is still available.';
        } else {
            historyLoaded.add(mode);
            const snapshot = snapshots[mode];
            const latestAt = snapshot?.performance?.latest_snapshot?.timestamp || '';
            historyLoadedThrough[mode] = payload.history.at(-1)?.timestamp || latestAt;
            historyErrors[mode] = '';
            if (snapshot) snapshots[mode] = { ...snapshot, performance: { ...snapshot.performance, history: payload.history } };
        }
        if (mode === accountMode) render();
    }

    async function loadSmartStockCharts({ force = false } = {}) {
        const range = smartStockChartRange;
        const cached = smartStockChartCache.get(range);
        if (!force && cached && Date.now() - cached.loadedAt < 60_000) {
            Object.assign(smartStockCharts, cached.charts);
            if (accountMode === 'smart') render();
            return;
        }
        if (smartStockChartLoadingRanges.has(range)) return;
        smartStockChartLoadingRanges.add(range);
        if (accountMode === 'smart') render();
        const apiRange = { '1D': '1d', '1W': '1w', '1M': '1mo', '3M': '1y', ALL: '5y' }[range];
        const results = await Promise.all(['SPCX', 'ANT'].map(async symbol => {
            try {
                const payload = await request(`/algo-trader/universe/${encodeURIComponent(symbol)}/history?range=${apiRange}`, {
                    signal: AbortSignal.timeout(ACCOUNT_TIMEOUT_MS),
                }, () => {});
                return [symbol, payload];
            } catch {
                return [symbol, null];
            }
        }));
        const charts = Object.fromEntries(results.map(([symbol, payload]) => [
            symbol, Array.isArray(payload?.points) ? { ...payload, error: false } : { points: [], error: true },
        ]));
        const loadedAt = Date.now();
        smartStockChartCache.set(range, { charts, loadedAt });
        smartStockChartLoadingRanges.delete(range);
        if (range === smartStockChartRange) {
            Object.assign(smartStockCharts, charts);
            if (accountMode === 'smart') render();
        }
    }

    async function checkSmartPair() {
        if (!smartPair.entry || !smartPair.exit || smartPair.checking) return;
        smartPair.checking = true;
        smartPair.result = null;
        smartPair.error = '';
        render();
        let requestError = '';
        const payload = await request('/algo-trader/smart-research/check-pair', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ entry: smartPair.entry, exit: smartPair.exit }),
            signal: AbortSignal.timeout(ACCOUNT_TIMEOUT_MS),
        }, message => { requestError = message; });
        smartPair.checking = false;
        if (payload?.result) {
            smartPair.result = payload.result;
            smartPair.error = '';
        } else {
            smartPair.error = requestError || 'The selected BUY and SELL could not be checked.';
        }
        if (accountMode === 'smart') render();
    }

    async function applySmartPairProposal(form) {
        if (!smartPair.result?.id || smartPair.applying || smartPair.checking) return;
        let token = String(form.querySelector('[name="order_token"]')?.value || '').trim();
        if (!token) {
            smartPair.applyError = 'Enter the order token to apply this setting.';
            render();
            return;
        }
        smartPair.applying = true;
        smartPair.applyError = '';
        render();
        let requestError = '';
        const payload = await request('/algo-trader/smart-research/apply-proposal', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-OpenStock-Order-Token': token },
            body: JSON.stringify({ pair_check_id: smartPair.result.id }),
            signal: AbortSignal.timeout(ACCOUNT_TIMEOUT_MS),
        }, message => { requestError = message; });
        token = '';
        smartPair.applying = false;
        if (payload?.result) {
            smartPair.result = payload.result;
            smartPair.applyError = '';
            void loadAccount('smart', { silent: true });
        } else {
            smartPair.applyError = requestError || 'The Smart setting could not be applied.';
        }
        if (accountMode === 'smart') render();
    }

    function selectSmartPairPoint(detail) {
        if (!detail || smartPair.checking) return;
        const point = { ...detail, chart_range: smartStockChartRange };
        const beginsPair = !smartPair.entry || Boolean(smartPair.exit);
        if (beginsPair) {
            smartPair.entry = { ...point, kind: 'entry', side: 'buy' };
            smartPair.exit = null;
            smartPair.result = null;
            smartPair.error = '';
            render();
            return;
        }
        if (smartPair.entry.symbol !== point.symbol || Date.parse(point.timestamp) <= Date.parse(smartPair.entry.timestamp)) {
            smartPair.error = 'Choose a later point on the same chart for the SELL.';
            render();
            return;
        }
        smartPair.exit = { ...point, kind: 'exit', side: 'sell' };
        smartPair.result = null;
        smartPair.error = '';
        render();
        void checkSmartPair();
    }

    function clearSmartPair() {
        if (smartPair.checking || smartPair.applying) return;
        smartPair.entry = null;
        smartPair.exit = null;
        smartPair.result = null;
        smartPair.error = '';
        smartPair.applyError = '';
        render();
    }

    async function loadMomentum() {
        momentum.loading = true;
        if (accountMode === 'momentum') render();
        const payload = await apiRequest('/algo-trader/momentum-paper', {}, message => { momentum.error = message; });
        momentum.loading = false;
        if (payload) { momentum.payload = payload; momentum.error = ''; }
        else if (!momentum.payload) momentum.error = 'The momentum paper view could not be loaded.';
        if (accountMode === 'momentum') { forceAccountSkeleton = false; render(); }
    }

    function load({ silent = false } = {}) {
        if (accountMode === 'momentum') return loadMomentum();
        return loadAccount(accountMode, { silent, loadHistory: ['equity', 'smart'].includes(accountMode) });
    }

    function setAccountModeFromRoute(mode) {
        const normalized = accountKey(mode);
        if (!['equity', 'smart', 'momentum'].includes(normalized)) return false;
        const changed = normalized !== accountMode;
        accountMode = normalized;
        errors[normalized] = '';
        activityPage = 0;
        if (changed) {
            forceAccountSkeleton = true;
            render();
        }
        return true;
    }

    function renderLoading() {
        forceAccountSkeleton = true;
        render();
    }

    async function loadOptionsArchive({ silent = false } = {}) {
        if (requestInFlight.has('options')) return;
        requestInFlight.add('options');
        if (!optionsResearchArchive && !silent) loadingAccounts.add('options');
        if (loadingAccounts.has('options')) renderResearch();
        const data = await request('/algo-trader/research/archive?account=options', { signal: AbortSignal.timeout(ACCOUNT_TIMEOUT_MS) }, () => {});
        requestInFlight.delete('options');
        loadingAccounts.delete('options');
        if (!data || !Array.isArray(data.history)) {
            if (!optionsResearchArchive) errors.options = 'Options research records could not be loaded.';
        } else {
            optionsResearchArchive = data;
            optionsArchiveLoaded = true;
            errors.options = '';
        }
        renderResearch();
    }

    async function loadResearch({ silent = false } = {}) {
        if (researchMode === 'smart') return loadSmartResearch({ silent });
        await Promise.all([
            loadAccount('equity', { silent }),
            loadOptionsArchive({ silent: silent && optionsArchiveLoaded }),
        ]);
        if (researchMode === 'equity') {
            forceResearchSkeleton = false;
            renderResearch();
        }
    }

    async function loadSmartResearch({ silent = false } = {}) {
        if (document.hidden || smartResearch.loading) return;
        smartResearch.loading = true;
        if (!smartResearch.snapshot && !silent) renderResearch();
        let requestError = '';
        const data = await request('/algo-trader?account=smart&include_history=0', { signal: AbortSignal.timeout(ACCOUNT_TIMEOUT_MS) }, message => {
            requestError = String(message || '');
        });
        smartResearch.loading = false;
        if (data?.account_type === 'smart') {
            smartResearch.snapshot = data;
            smartResearch.error = '';
        } else if (!smartResearch.snapshot) {
            smartResearch.error = requestError || 'Smart research data could not be loaded.';
        }
        if (researchMode === 'smart') forceResearchSkeleton = false;
        renderResearch();
    }

    let pollLoad = null;
    function startPolling() {
        stopPolling();
        pollLoad = load;
        pollTimer = window.setInterval(() => pollLoad?.({ silent: true }), 15000);
    }

    function startResearchPolling() {
        stopPolling();
        pollLoad = loadResearch;
        pollTimer = window.setInterval(() => pollLoad?.({ silent: true }), 15000);
    }

    function stopPolling() {
        if (pollTimer) window.clearInterval(pollTimer);
        pollTimer = null;
        pollLoad = null;
    }

    host?.addEventListener('click', event => {
        const button = event.target.closest('button');
        if (!button || !host.contains(button)) return;
        if (button.dataset.accountMode) {
            const mode = accountKey(button.dataset.accountMode);
            if (!['equity', 'smart', 'momentum'].includes(mode) || mode === accountMode) return;
            accountMode = mode;
            errors[mode] = '';
            activityPage = 0;
            forceAccountSkeleton = true;
            render();
            load({ silent: Boolean(snapshots[mode]) });
        } else if (button.dataset.stockRange) {
            const selectedRange = button.dataset.stockRange;
            if (['1D', '1W', '1M', '3M', 'ALL'].includes(selectedRange) && selectedRange !== smartStockChartRange) {
                smartStockChartRange = selectedRange;
                render();
                void loadSmartStockCharts();
            }
        } else if (button.dataset.range) {
            range = button.dataset.range;
            render();
        } else if (button.dataset.activityPage !== undefined) {
            const requestedPage = Number(button.dataset.activityPage);
            if (Number.isInteger(requestedPage)) {
                activityPage = requestedPage;
                render();
            }
        } else if (button.dataset.action === 'retry-history') {
            historyErrors[accountMode] = '';
            void loadPerformanceHistory(accountMode);
        } else if (button.dataset.action === 'retry-stock-history') {
            void loadSmartStockCharts({ force: true });
        } else if (button.dataset.action === 'retry') {
            errors[accountMode] = '';
            load();
        } else if (button.dataset.smartPairClear !== undefined) {
            clearSmartPair();
        }
    });
    host?.addEventListener('chartpointselect', event => {
        if (accountMode !== 'smart' || !event.detail || smartPair.checking || smartPair.applying) return;
        if (!['SPCX', 'ANT'].includes(String(event.detail.symbol || '').toUpperCase())) return;
        selectSmartPairPoint(event.detail);
    });
    host?.addEventListener('submit', event => {
        const form = event.target.closest('form[data-smart-apply-proposal]');
        if (!form || !host.contains(form)) return;
        event.preventDefault();
        void applySmartPairProposal(form);
    });
    researchHost?.addEventListener('click', event => {
        const button = event.target.closest('[data-lab-account-mode]');
        if (button && ['equity', 'options'].includes(button.dataset.labAccountMode)) researchLabMode = button.dataset.labAccountMode;
    }, true);
    researchHost?.addEventListener('click', event => {
        const button = event.target.closest('button');
        if (!button || !researchHost.contains(button)) return;
        if (button.dataset.researchMode) {
            const mode = button.dataset.researchMode;
            if (!['equity', 'smart'].includes(mode) || mode === researchMode) return;
            researchMode = mode;
            errors[mode] = '';
            renderResearchLoading();
            loadResearch({ silent: mode === 'equity' ? Boolean(snapshots.equity && optionsArchiveLoaded) : Boolean(smartResearch.snapshot) });
        } else if (button.dataset.researchFilter) {
            const group = button.dataset.researchGroup;
            if (!['equity', 'options'].includes(group)) return;
            researchFilters[group] = button.dataset.researchFilter;
            selectedRunDates[group] = null;
            researchPages[group] = 1;
            renderResearch();
        } else if (button.dataset.researchPage !== undefined) {
            const group = button.dataset.researchGroup;
            const requestedPage = Number(button.dataset.researchPage);
            if (['equity', 'options'].includes(group) && Number.isInteger(requestedPage) && requestedPage >= 1) {
                researchPages[group] = requestedPage;
                renderResearch();
            }
        } else if (button.dataset.runDate) {
            const group = button.dataset.researchGroup;
            if (!['equity', 'options'].includes(group)) return;
            selectedRunDates[group] = button.dataset.runDate;
            renderResearch();
        } else if (button.dataset.smartResearchRetry !== undefined) {
            void loadSmartResearch();
        } else if (button.dataset.researchAction === 'retry') {
            errors.equity = '';
            errors.options = '';
            optionsArchiveLoaded = false;
            loadResearch();
        }
    });
    document.addEventListener('visibilitychange', () => {
        if (!document.hidden && pollTimer) pollLoad?.({ silent: true });
    });

    function setResearchModeFromRoute(mode) {
        if (!['equity', 'smart'].includes(mode)) return false;
        const changed = mode !== researchMode;
        researchMode = mode;
        if (changed) renderResearchLoading();
        return true;
    }

    return { load, render, renderLoading, loadResearch, renderResearch, renderResearchLoading, setAccountModeFromRoute, setResearchModeFromRoute, startPolling, startResearchPolling, stopPolling };
}
