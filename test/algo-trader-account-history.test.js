'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { fetchAlpacaPortfolioHistory, historyRows, mergePortfolioHistory } = require('../server/algo-trader/account-history');

const stamp = value => Date.parse(value) / 1000;

test('Alpaca portfolio history becomes daily account rows and is cached briefly', async () => {
    let calls = 0;
    const now = () => 1_800_000_000_000;
    const env = {
        ALPACA_EQUITY_API_KEY: 'equity-history-key',
        ALPACA_EQUITY_API_SECRET: 'equity-history-secret',
        ALPACA_EQUITY_ACCOUNT_ID: 'equity-history-account',
    };
    const fetchImpl = async (url, options) => {
        calls += 1;
        assert.equal(url, 'https://paper-api.alpaca.markets/v2/account/portfolio/history?period=1A&timeframe=1D');
        assert.equal(options.headers['APCA-API-KEY-ID'], env.ALPACA_EQUITY_API_KEY);
        assert.equal(options.headers['APCA-API-SECRET-KEY'], env.ALPACA_EQUITY_API_SECRET);
        return {
            ok: true,
            json: async () => ({
                timestamp: [stamp('2026-11-27T21:00:00Z'), stamp('2026-11-30T21:00:00Z')],
                equity: [100_000, 101_000],
            }),
        };
    };

    const first = await fetchAlpacaPortfolioHistory('equity', env, { fetchImpl, now });
    const second = await fetchAlpacaPortfolioHistory('equity', env, { fetchImpl, now });

    assert.equal(calls, 1);
    assert.equal(first.length, 2);
    assert.equal(first[0].equity, 100_000);
    assert.equal(first[0].daily_pnl, null);
    assert.equal(first[1].daily_pnl, 1_000);
    assert.equal(first[1].daily_pnl_pct, 1);
    assert.deepEqual(second, first);
});

test('live account URLs are not queried unless live access is enabled', async () => {
    let calls = 0;
    const history = await fetchAlpacaPortfolioHistory('smart', {
        ALPACA_SMART_API_KEY: 'smart-history-key',
        ALPACA_SMART_API_SECRET: 'smart-history-secret',
        ALPACA_SMART_BASE_URL: 'https://api.alpaca.markets/v2',
    }, {
        fetchImpl: async () => { calls += 1; throw new Error('must not fetch'); },
    });

    assert.deepEqual(history, []);
    assert.equal(calls, 0);
});

test('provider daily history ends before local intraday snapshots begin', () => {
    const daily = historyRows({
        timestamp: [stamp('2026-11-27T21:00:00Z'), stamp('2026-11-30T21:00:00Z'), stamp('2026-12-03T21:00:00Z')],
        equity: [100, 101, 103],
    });
    const snapshots = [{
        date: '2026-12-01', timestamp: '2026-12-01T15:05:00Z', equity: 102,
        cash: 40, invested: 62, position_count: 1, daily_pnl: 1, daily_pnl_pct: 1,
        snapshot_kind: 'intraday',
    }];

    const combined = mergePortfolioHistory(daily, snapshots);

    assert.deepEqual(combined.map(point => point.equity), [100, 101, 102, 103]);
    assert.equal(combined[2].snapshot_kind, 'intraday');
});
