'use strict';

const { configuredWatchlist, makeQuote } = require('./alpaca-profile');
const demoMarketData = require('./demo-market-data');

function createAlpacaQuoteFeed({ app, now = () => new Date(), refreshMs = Number(process.env.ALPACA_LIVE_PRICE_REFRESH_MS || 5000) } = {}) {
    const ttlMs = Math.min(Math.max(Number(refreshMs) || 5000, 1000), 30000);
    let cached = null;
    let cachedAtMs = 0;
    let inflight = null;

    async function refresh() {
        if (!app.locals.demoMode && typeof app.locals.alpacaClient.isConfigured === 'function' && !app.locals.alpacaClient.isConfigured()) {
            return { observed_at: now().toISOString(), refresh_ms: ttlMs, feed: null, prices: [] };
        }
        const stocks = configuredWatchlist(app.locals.db);
        const result = await app.locals.alpacaClient.getLatestQuotes(stocks.map(stock => stock.symbol));
        const prices = stocks.map(stock => {
                const quote = makeQuote(result.quotes[stock.symbol]);
                return quote ? {
                    stock_id: stock.id,
                    symbol: stock.symbol,
                    currency: 'USD',
                    ...quote,
                    feed: result.feed,
                    // Both demo sources stay explicitly labelled as demo rather than Alpaca market data.
                    source: result.feed === 'simulated' ? 'demo' : result.feed === 'yfinance' ? 'demo_yfinance' : `alpaca_${result.feed}_quote`
                } : null;
            }).filter(Boolean);
        const latestQuoteTime = prices.map(quote => Date.parse(quote.quote_time)).filter(Number.isFinite).sort((a, b) => b - a)[0];
        return {
            observed_at: result.feed === 'yfinance' && latestQuoteTime ? new Date(latestQuoteTime).toISOString() : now().toISOString(),
            refresh_ms: ttlMs,
            feed: result.feed,
            prices
        };
    }

    return {
        async get({ force = false } = {}) {
            if (cached?.feed === 'yfinance' && !demoMarketData.active()) { cached = null; cachedAtMs = 0; }
            const age = cached ? now().getTime() - cachedAtMs : Infinity;
            if (!force && cached && age < ttlMs) return { ...cached, cached: true, refreshing: false };
            if (!inflight) inflight = refresh().then(value => { cached = value; cachedAtMs = now().getTime(); return value; }).finally(() => { inflight = null; });
            if (cached && !force) return { ...cached, cached: true, refreshing: true };
            return { ...(await inflight), cached: false, refreshing: false };
        }
    };
}

module.exports = { createAlpacaQuoteFeed };
