import { apiRequest } from './modules/api.js';
import { createState, sortedStocks, indexStocks } from './modules/state.js';
import { createCharts } from './modules/charts.js?demo-mode=1&alpaca-usd-only=1&smart-chart-select=1&candidate-markers=1';
import { createDashboard } from './modules/dashboard.js?title-cleanup=1&skeleton=1&demo-mode=1&alpaca-usd-only=1&silent-abort=1&empty-watchlist=3';
import { createJournal } from './modules/journal.js?trade-pagination=2&title-cleanup=1&alpaca-usd-only=1&equity-periods=1&demo-trade-history=1&daily-right-align=1&equity-geometry=1&journal-loading=1&donation-popup=2';
import { createDonationPopup } from './modules/donation-popup.js?donation-popup=3';
import { shimmerLine } from './modules/skeletons.js?shimmer=1';
import { createAlgoTrader } from './modules/algo-trader.js?v=3.6.1&progressive-history=2&research-control=9&research-lab=3&options-api-guard=1&strategy-scorecard=2&appearance=1&optimizer-table=1&chart-range=1&coordinator-regime=1&research-page=1&demo-mode=1&split-modules=1&momentum-demo=2&life-pl=1&loading-mark=1&smart-pullback=1&smart-research=4&page-skeleton=2&smart-cash=1&smart-positions=3&smart-stock-charts=3&smart-candidates=7&candidate-markers=1&live-setting-review=1&mobile-pair-review=1&growth-curve=1&theta-history-setup=1&api-diagnostics=1&startup-history-retry=1';
import { createSettings } from './modules/settings.js';
import { createConfig } from './modules/config.js?v=3.6.1&demo-real=3&empty-watchlist=3';
import { createAlgoUniverse } from './modules/algo-universe.js?cards=1&demo-mode=1&page-skeleton=1&api-diagnostics=1';
import { mountAdSenseConsent } from './modules/adsense-consent.js?consent=1';

const state = createState();
let pageLoadId = 0;
let renderedPage = null;
let lastConfigFocusHash = null;
let stockRevision = 0;
const stockMutationTokens = new Map();
const donationPopup = createDonationPopup();
function replaceStocks(next) { state.stocks = sortedStocks(next); state.stockMap = indexStocks(state.stocks); }
function upsertStock(stock) { replaceStocks([...state.stocks.filter(item => item.id !== stock.id), stock]); }
function removeStockFromState(id) { replaceStocks(state.stocks.filter(stock => stock.id !== id)); }
function beginStockMutation(id) { const token=(stockMutationTokens.get(id)||0)+1; stockMutationTokens.set(id, token); stockRevision += 1; return token; }
function isCurrentStockMutation(id, token) { return stockMutationTokens.get(id) === token; }
// Toasts live in a fixed layer, so popping in and out never moves the page.
function showA(message, type='i') { const layer=document.getElementById('toast-layer'); if(!layer)return; const alert=document.createElement('div'); alert.className=`alert-box toast ${type}`; alert.textContent=message; layer.appendChild(alert); setTimeout(()=>alert.remove(),5000); }
function pageFromHash(hash=window.location.hash) { const requested=hash.replace('#/','').split('?')[0]||'dashboard'; const page=requested==='smart-research'?'algo-research':requested; return ['dashboard','algo-universe','journal','config','algo-trader','algo-research','settings'].includes(page)?page:'dashboard'; }
function showPage(page) { document.querySelectorAll('nav a').forEach(link=>link.classList.toggle('active',link.dataset.page===page)); ['dashboard','algo-universe','journal','config','algo-trader','algo-research','settings'].forEach(name=>document.getElementById(`page-${name}`).classList.toggle('hidden',name!==page)); }
function dt(id) { document.getElementById(id)?.classList.toggle('open'); }
async function af(path, options={}, onError) { return apiRequest(path, options, (message, details)=>onError ? onError(message, details) : showA(message,'error')); }
apiRequest('/demo-status').then(status => {
    if (!status) return;
    const demoMode = status.demo_mode === true;
    donationPopup.setMode(demoMode);
    if (demoMode) {
        document.documentElement.dataset.demo = '1';
        const banner = document.getElementById('demo-mode-banner');
        if (banner) banner.hidden = false;
        const footerLink = document.getElementById('demo-version-footer');
        if (footerLink) footerLink.hidden = false;
        mountAdSenseConsent();
    }
    showStartupStatus(status);
});
function showStartupStatus(status) {
    const popup = document.getElementById('startup-status-popup');
    if (!popup) return;
    const mode = status.mode || (status.demo_mode ? 'demo' : status.alpaca_configured ? status.account_mode : 'setup_required');
    if (mode === 'demo') return;
    const copy = {
        setup_required: ['OpenStock is ready for setup', 'No Alpaca account is connected yet. This normal start is not using simulated demo data. Add the manual-account API keys to .env and restart; use npm run demo only when you want the isolated simulated demo.'],
        paper: ['Paper account endpoint configured', 'OpenStock is configured for the Alpaca paper endpoint. The broker connection has not been verified yet, and no order is placed automatically.'],
        live: ['Live account endpoint configured', 'OpenStock is configured for Alpaca’s live endpoint. The broker connection has not been verified yet; live orders remain subject to the existing safety controls.'],
        demo: ['Demo mode is active', 'Market quotes and price charts may use Yahoo Finance historical data; they revert to simulation if Yahoo data fails. Orders, positions and account activity remain simulated. No broker is contacted.'],
    }[mode] || ['OpenStock startup status', 'Review the OpenStock services managed by this process.'];
    document.getElementById('startup-status-title').textContent = copy[0];
    document.getElementById('startup-status-message').textContent = copy[1];
    const list = document.getElementById('startup-status-services');
    list.replaceChildren();
    const stateLabel = state => ({ active: 'Active', starting: 'Starting', waiting_for_credentials: 'Waiting for credentials', not_started: 'Not started', stopped: 'Stopped' }[state] || state || 'Unknown');
    for (const service of status.services || []) {
        const item = document.createElement('li');
        const name = document.createElement('strong');
        const state = document.createElement('span');
        name.textContent = service.name;
        const interval = service.state === 'active'
            ? service.interval_seconds ? ' · every ' + service.interval_seconds + ' s' : service.interval_minutes ? ' · every ' + service.interval_minutes + ' min' : ''
            : '';
        state.textContent = stateLabel(service.state) + interval;
        item.append(name, state);
        list.append(item);
    }
    const setup = document.getElementById('startup-status-setup');
    setup.hidden = !(status.setup || []).length;
    setup.textContent = (status.setup || []).join(' · ');
    popup.querySelector('.startup-status-primary').hidden = mode === 'demo';
    const signature = mode + ':' + (status.services || []).map(service => service.name + '=' + service.state).join(',');
    try {
        if (localStorage.getItem('openstock.startup-status.v1') === signature) return;
        localStorage.setItem('openstock.startup-status.v1', signature);
    } catch {}
    popup.hidden = false;
    popup.querySelector('.startup-status-close')?.focus();
    popup.querySelectorAll('[data-startup-dismiss]').forEach(button => button.addEventListener('click', () => { popup.hidden = true; }, { once: true }));
}
const charts = createCharts({ request:af, historyCache:state.historyCache });
function renderCurrentPage() { const page=pageFromHash(); showPage(page); if(page==='dashboard')dashboard.renderDashboard(); else if(page==='journal')journal.renderJournal(); else if(page==='algo-trader')algoTrader.render(); else if(page==='algo-research')algoTrader.renderResearch(); else if(page==='algo-universe')algoUniverse.render(); else if(page==='settings')settings.render(); }
const context = { getStocks:()=>state.stocks, getStockMap:()=>state.stockMap, getTrades:()=>state.trades, getTradePagination:()=>state.tradePagination, getCapitalEvents:()=>state.capitalEvents, getAnalytics:()=>state.analytics, request:af, replaceStocks, upsertStock, removeStockFromState, beginStockMutation, isCurrentStockMutation, getStockRevision:()=>stockRevision, incrementStockRevision:()=>++stockRevision, showA, renderCurrentPage, reloadCurrentPage:()=>loadPage(pageFromHash()), pageFromHash, nav, charts, setJournalPage:page=>{state.journalPage=page;}, reloadJournal:(page=state.journalPage)=>loadPage('journal', page) };
const dashboard = createDashboard(context);
const journal = createJournal(context);
const algoTrader = createAlgoTrader({ request:af, charts });
const algoUniverse = createAlgoUniverse({ request:af, charts });
const settings = createSettings();
const configMessage = (message, type='i') => showA(message, type);
const config = createConfig({
    request: (path, options) => af(path, options, message => configMessage(message, 'error')),
    reload: () => loadPage(pageFromHash()),
    notify: configMessage,
});
settings.initialize();
function renderDashboardLoading() {
    const container = document.getElementById('page-dashboard');
    container.setAttribute('aria-busy', 'true');
    const skeletonCard = '<div class="dashboard-skeleton-card" aria-hidden="true"><i></i><b></b><span></span></div>';
    container.innerHTML = '<header><h1>OpenStock</h1><p class="subtitle">Loading live prices and account data…</p></header><div class="summary dashboard-skeleton-summary" aria-hidden="true">' + Array.from({ length: 3 }, () => '<div class="summary-card dashboard-skeleton-summary-card"><i></i><b></b></div>').join('') + '</div><div class="last-update" role="status">Preparing your watchlist…</div><div class="stock-grid dashboard-skeleton-grid" aria-hidden="true">' + Array.from({ length: 3 }, () => skeletonCard).join('') + '</div>';
}

function renderConfigLoading() {
    const container = document.getElementById('page-config');
    container.setAttribute('aria-busy', 'true');
    const cards = Array.from({ length: 4 }, () => `<div class="config-loading-stat">${shimmerLine('config-loading-label')}${shimmerLine('config-loading-value')}</div>`).join('');
    const rows = Array.from({ length: 6 }, () => `<div class="config-loading-row">${shimmerLine()}${shimmerLine()}${shimmerLine()}${shimmerLine()}</div>`).join('');
    container.innerHTML = `<header><h1>Configure</h1><p class="subtitle" role="status">Loading alert levels and account settings…</p></header>
        <section class="config-loading-stats" aria-hidden="true">${cards}</section>
        <section class="card config-loading-panel" aria-hidden="true"><div class="config-loading-panel-heading">${shimmerLine('config-loading-heading')}${shimmerLine('config-loading-short')}</div>${rows}</section>`;
}

function nav(hash) { const page=pageFromHash(hash); const target=page==='dashboard'?'':`#/${page}`; if(window.location.hash!==target){window.location.hash=target;return;} loadPage(page); }
async function loadPage(page, journalPage=state.journalPage) {
    const loadId=++pageLoadId;
    const startRevision=stockRevision;
    const routeQuery = new URLSearchParams(window.location.hash.split('?')[1] || '');
    const requestedPage = window.location.hash.replace('#/','').split('?')[0];
    const routeAccount = routeQuery.get('account');
    const routeResearchMode = routeQuery.get('account') || (requestedPage === 'smart-research' ? 'smart' : null);
    if(page!=='dashboard')dashboard.stopLivePolling();
    if(page!=='algo-trader'&&page!=='algo-research')algoTrader.stopPolling();
    if(page!=='algo-universe')algoUniverse.stopPolling();
    if(page!=='config')config.stopLivePolling();
    if(page==='algo-trader'&&routeAccount)algoTrader.setAccountModeFromRoute(routeAccount);
    if(page==='algo-research'&&routeResearchMode)algoTrader.setResearchModeFromRoute(routeResearchMode);
    showPage(page);
    // A refresh keeps the current content until new data arrives, so saves and rearms do not blank the screen.
    if(renderedPage!==page) {
        if(page==='dashboard') renderDashboardLoading();
        else if(page==='journal') journal.renderLoading();
        else if(page==='config') renderConfigLoading();
        else if(page==='algo-trader') algoTrader.renderLoading();
        else if(page==='algo-research') algoTrader.renderResearchLoading();
        else if(page==='algo-universe') algoUniverse.renderLoading();
        else if(page!=='settings') document.getElementById('page-' + page).innerHTML='<div class="loading">Loading...</div>';
    }
    renderedPage=page;
    if(page==='settings'){
        settings.render();
        return;
    }
    if(page==='dashboard'){
        const data=await af('/dashboard');
        if(loadId!==pageLoadId||pageFromHash()!==page)return;
        if(!data){const container=document.getElementById('page-dashboard');container.removeAttribute('aria-busy');container.innerHTML='<header><h1>OpenStock</h1></header><div class="alert-box error">Dashboard market data is unavailable.</div>';return;}
        if(data&&stockRevision===startRevision)replaceStocks(data.stocks);
        dashboard.renderDashboard();
        return;
    }
    if(page==='config'){
        const [data, orders]=await Promise.all([af('/dashboard'), af('/alpaca/orders/config')]);
        if(loadId!==pageLoadId||pageFromHash()!==page)return;
        if(!data){const container=document.getElementById('page-config');container.removeAttribute('aria-busy');container.innerHTML='<header><h1>Configure</h1></header><div class="alert-box error">Alpaca alert levels are unavailable.</div>';return;}
        const query=new URLSearchParams(window.location.hash.split('?')[1]||'');
        if(query.get('stock')&&window.location.hash!==lastConfigFocusHash){ lastConfigFocusHash=window.location.hash; config.focus(query.get('stock'), query.get('level')); }
        document.getElementById('page-config').removeAttribute('aria-busy');
        config.render(data.stocks, orders?.orders, data.retired_symbols);
        return;
    }
    if(page==='journal'){
        const data=await af('/alpaca/journal');
        if(loadId!==pageLoadId||pageFromHash()!==page)return;
        if(data)journal.renderAlpacaJournal(data);
        else {const container=document.getElementById('page-journal');container.removeAttribute('aria-busy');container.innerHTML='<header><h1>Trading Journal</h1><p class="subtitle">Alpaca · USD</p></header><div class="alert-box error">Alpaca account activity is unavailable.</div>';}
        return;
    }
    if(page==='algo-trader'){
        await algoTrader.load();
        if(loadId!==pageLoadId||pageFromHash()!==page)return;
        algoTrader.render();
        algoTrader.startPolling();
        return;
    }
    if(page==='algo-research'){
        await algoTrader.loadResearch();
        if(loadId!==pageLoadId||pageFromHash()!==page)return;
        algoTrader.renderResearch();
        algoTrader.startResearchPolling();
        return;
    }
    if(page==='algo-universe'){
        algoUniverse.startPolling();
        return;
    }
}
Object.assign(window, { ...dashboard, ...journal, nav, dt, showA });
function enableStandalonePullToRefresh() {
  const indicator = document.getElementById('pull-refresh-indicator');
  const standalone = window.matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
  if (!standalone || !indicator) return;
  document.documentElement.classList.add('pwa-standalone');

  const label = indicator.querySelector('.pull-refresh-label');
  const icon = indicator.querySelector('.pull-refresh-icon');
  const threshold = 88;
  let gesture = null;

  function hideIndicator() {
    indicator.classList.remove('is-pulling', 'is-ready', 'is-refreshing');
    indicator.style.removeProperty('--pull-offset');
    indicator.setAttribute('aria-hidden', 'true');
    label.textContent = 'Pull to refresh';
    icon.textContent = '↓';
  }

  document.addEventListener('touchstart', event => {
    gesture = null;
    hideIndicator();
    const scrollTop = document.scrollingElement?.scrollTop ?? window.scrollY;
    if (event.touches.length !== 1 || scrollTop > 0) return;
    const target = event.target instanceof Element ? event.target : null;
    if (target?.closest('input, textarea, select, [contenteditable="true"]')) return;
    const touch = event.touches[0];
    gesture = { startX: touch.clientX, startY: touch.clientY, distance: 0 };
  }, { passive: true });

  document.addEventListener('touchmove', event => {
    if (!gesture) return;
    if (event.touches.length !== 1) { gesture = null; hideIndicator(); return; }
    const touch = event.touches[0];
    const deltaX = touch.clientX - gesture.startX;
    const deltaY = touch.clientY - gesture.startY;
    const scrollTop = document.scrollingElement?.scrollTop ?? window.scrollY;
    if (deltaY <= 0 || Math.abs(deltaX) > Math.max(12, deltaY * .65) || scrollTop > 0) {
      gesture = null;
      hideIndicator();
      return;
    }
    if (deltaY < 10) return;

    gesture.distance = deltaY;
    indicator.style.setProperty('--pull-offset', `${Math.min(deltaY - 8, 72)}px`);
    indicator.classList.add('is-pulling');
    indicator.setAttribute('aria-hidden', 'false');
    if (deltaY >= threshold) {
      indicator.classList.add('is-ready');
      label.textContent = 'Release to refresh';
      icon.textContent = '↑';
    } else {
      indicator.classList.remove('is-ready');
      label.textContent = 'Pull to refresh';
      icon.textContent = '↓';
    }
  }, { passive: true });

  document.addEventListener('touchend', event => {
    if (event.touches.length > 0) { gesture = null; hideIndicator(); return; }
    if (!gesture) return;
    const shouldRefresh = gesture.distance >= threshold;
    gesture = null;
    if (!shouldRefresh) { hideIndicator(); return; }
    indicator.classList.remove('is-pulling', 'is-ready');
    indicator.classList.add('is-refreshing');
    label.textContent = 'Refreshing…';
    icon.textContent = '↻';
    indicator.setAttribute('aria-hidden', 'false');
    window.location.reload();
  }, { passive: true });

  document.addEventListener('touchcancel', () => { gesture = null; hideIndicator(); }, { passive: true });
}
enableStandalonePullToRefresh();
window.addEventListener('hashchange',event=>{
    const page = pageFromHash();
    if (pageFromHash(new URL(event.oldURL).hash) !== page) donationPopup.pageChanged();
    loadPage(page);
});
// The Settings button toggles: from another page it opens Settings, and on Settings it goes back to the page you came from.
let returnHash='';
window.addEventListener('hashchange',event=>{ const from=new URL(event.oldURL).hash; if(pageFromHash(from)!=='settings') returnHash=from; });
document.addEventListener('click',event=>{
    const link=event.target.closest('a.settings-nav-button');
    if(!link||pageFromHash()!=='settings') return;
    event.preventDefault();
    window.location.hash=returnHash;
});
document.addEventListener('click',event=>{ if(!event.target.closest('.dropdown'))document.querySelectorAll('.dropdown.open').forEach(dropdown=>dropdown.classList.remove('open')); });
loadPage(pageFromHash());
