'use strict';

const { createHash } = require('node:crypto');

const PAPER_BASE = 'https://paper-api.alpaca.markets/v2';
const HISTORY_CACHE_MS = 60_000;
const HISTORY_TIMEOUT_MS = 5_000;
const historyCache = new Map();
const historyRequests = new Map();

function historyRows(portfolio) {
    const stamps = Array.isArray(portfolio?.timestamp) ? portfolio.timestamp : [];
    const values = Array.isArray(portfolio?.equity) ? portfolio.equity : [];
    const rows = [];
    let previous = null;
    stamps.forEach((stamp, index) => {
        const equity = Number(values[index]);
        const at = new Date(Number(stamp) * 1000);
        if (!Number.isFinite(equity) || equity <= 0 || Number.isNaN(at.getTime())) return;
        const change = previous === null ? null : equity - previous;
        rows.push({
            date: at.toISOString().slice(0, 10),
            timestamp: at.toISOString(),
            equity,
            daily_pnl: change,
            daily_pnl_pct: change === null || previous <= 0 ? null : change / previous * 100,
            snapshot_kind: 'daily',
        });
        previous = equity;
    });
    return rows;
}

function mergePortfolioHistory(providerHistory, snapshots) {
    const daily = Array.isArray(providerHistory) ? providerHistory : [];
    const local = Array.isArray(snapshots) ? snapshots : [];
    if (!local.length) return daily;
    const firstSnapshotAt = local[0]?.timestamp || null;
    const lastSnapshotAt = local.at(-1)?.timestamp || null;
    if (!firstSnapshotAt || !lastSnapshotAt) return local;
    return [
        ...daily.filter(point => point.timestamp && (point.timestamp < firstSnapshotAt || point.timestamp > lastSnapshotAt)),
        ...local,
    ].sort((left, right) => String(left.timestamp || left.date).localeCompare(String(right.timestamp || right.date)));
}

async function fetchAlpacaPortfolioHistory(account, env = process.env, { fetchImpl = fetch, now = Date.now } = {}) {
    const prefix = String(account || '').trim().toUpperCase();
    if (!['EQUITY', 'SMART'].includes(prefix)) throw new Error(`Unsupported Algo account history: ${account}`);
    const key = String(env[`ALPACA_${prefix}_API_KEY`] || '').trim();
    const secret = String(env[`ALPACA_${prefix}_API_SECRET`] || '').trim();
    const accountId = String(env[`ALPACA_${prefix}_ACCOUNT_ID`] || '').trim();
    if (!key || !secret) return [];

    const base = String(env[`ALPACA_${prefix}_BASE_URL`] || PAPER_BASE).trim().replace(/\/+$/, '');
    if (!base || (base !== PAPER_BASE && env.ALPACA_ALLOW_LIVE !== '1')) return [];
    const identity = createHash('sha256').update(`${accountId}\0${key}`).digest('hex');
    const cacheKey = `${prefix}:${base}:${identity}`;
    const currentTime = now();
    const cached = historyCache.get(cacheKey);
    if (cached && currentTime - cached.fetchedAt < HISTORY_CACHE_MS) return cached.rows;
    if (historyRequests.has(cacheKey)) return historyRequests.get(cacheKey);

    const request = (async () => {
        try {
            const url = `${base}/account/portfolio/history?period=1A&timeframe=1D`;
            const response = await fetchImpl(url, {
                headers: { 'APCA-API-KEY-ID': key, 'APCA-API-SECRET-KEY': secret },
                signal: AbortSignal.timeout(HISTORY_TIMEOUT_MS),
            });
            if (!response.ok) throw new Error(`Alpaca portfolio history returned HTTP ${response.status}`);
            const rows = historyRows(await response.json());
            historyCache.set(cacheKey, { rows, fetchedAt: now() });
            return rows;
        } catch (error) {
            console.warn(`Algo ${prefix.toLowerCase()} portfolio history unavailable: ${error.message}`);
            return cached?.rows || [];
        } finally {
            historyRequests.delete(cacheKey);
        }
    })();
    historyRequests.set(cacheKey, request);
    return request;
}

module.exports = { historyRows, mergePortfolioHistory, fetchAlpacaPortfolioHistory };
