'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { initDatabase } = require('../database/init');
const OpenStockDB = require('../database/db');
const { createApp } = require('../server');
const { detectDemoSetup } = require('../server/demo-setup');

test('normal startup without credentials requires setup and does not infer demo mode', () => {
    assert.deepEqual(detectDemoSetup({ env: {} }), {
        demo_mode: false,
        setup_required: true,
        mode: 'setup_required',
        account_mode: null,
        setup: ['Add Alpaca API credentials to .env'],
        alpaca_configured: false,
    });
});

test('the demo mode is explicit and the configured paper/live endpoint is reported without keys', () => {
    const demo = detectDemoSetup({ env: { OPENSTOCK_DEMO_MODE: '1' } });
    assert.equal(demo.mode, 'demo');
    assert.equal(demo.demo_mode, true);
    assert.equal(demo.setup_required, false);
    const credentials = { ALPACA_MANUAL_API_KEY: 'key', ALPACA_MANUAL_API_SECRET: 'secret' };
    assert.equal(detectDemoSetup({ env: { ...credentials, ALPACA_MANUAL_BASE_URL: 'https://paper-api.alpaca.markets/v2' } }).mode, 'paper');
    assert.equal(detectDemoSetup({ env: { ...credentials, ALPACA_MANUAL_BASE_URL: 'https://api.alpaca.markets' } }).mode, 'live');
    assert.equal(detectDemoSetup({ env: credentials }).mode, 'live');
});

test('fresh setup APIs stay usable without broker calls and report only process-managed services', async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openstock-setup-required-'));
    const file = path.join(dir, 'setup.db');
    initDatabase({ dbPath: file, seedDefaults: false, silent: true });
    const db = new OpenStockDB(file);
    const app = createApp({ db, demoMode: false });
    app.locals.alpacaClient = { isConfigured: () => false, getPositions: async () => { throw new Error('should not call broker'); }, getLatestQuotes: async () => { throw new Error('should not call broker'); } };
    const server = await new Promise(resolve => { const listener = app.listen(0, '127.0.0.1', () => resolve(listener)); });
    app.locals.runtimeServices.web = 'active';
    t.after(() => { server.close(); db.db.close(); fs.rmSync(dir, { recursive: true, force: true }); });
    const base = 'http://127.0.0.1:' + server.address().port;
    const status = await (await fetch(base + '/api/demo-status')).json();
    assert.equal(status.mode, 'setup_required');
    assert.equal(status.demo_mode, false);
    assert.equal(status.setup_required, true);
    assert.ok(status.services.some(service => service.name === 'OpenStock dashboard and API' && service.state === 'active'));
    assert.ok(status.services.some(service => service.name === 'Alpaca price and alert monitor' && service.state === 'waiting_for_credentials'));
    const dashboard = await fetch(base + '/api/dashboard');
    assert.equal(dashboard.status, 200);
    assert.deepEqual((await dashboard.json()).stocks, []);
    const prices = await fetch(base + '/api/live-prices');
    assert.equal(prices.status, 200);
    assert.deepEqual((await prices.json()).prices, []);
    const config = await (await fetch(base + '/api/alpaca/orders/config')).json();
    assert.equal(config.orders.mode, 'setup_required');
});
