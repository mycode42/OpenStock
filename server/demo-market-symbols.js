'use strict';

const { WATCHLIST } = require('./demo-seed');

const UNIVERSE = Object.freeze([
    { symbol: 'AAPL', category: 'large_cap', sector: 'technology' },
    { symbol: 'AMZN', category: 'large_cap', sector: 'consumer_discretionary' },
    { symbol: 'AMD', category: 'large_cap', sector: 'semiconductors' },
    { symbol: 'COST', category: 'quality', sector: 'consumer_staples' },
    { symbol: 'GOOGL', category: 'large_cap', sector: 'communication_services' },
    { symbol: 'META', category: 'large_cap', sector: 'communication_services' },
    { symbol: 'MSFT', category: 'large_cap', sector: 'technology' },
    { symbol: 'NVDA', category: 'momentum', sector: 'semiconductors' },
]);

const DEMO_MARKET_SYMBOLS = Object.freeze([...new Set([
    ...WATCHLIST.map(stock => stock.symbol),
    ...UNIVERSE.map(stock => stock.symbol),
    'SPCX', 'ANT',
])]);

module.exports = { DEMO_MARKET_SYMBOLS, UNIVERSE };
