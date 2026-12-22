'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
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

test('demo HTML defaults to Miami dark without overriding saved appearance', async t => {
    async function loadHtml(demoMode) {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openstock-theme-test-'));
        const file = path.join(dir, 'theme.db');
        initDatabase({ dbPath: file, seedDefaults: false, silent: true });
        const db = new OpenStockDB(file);
        const app = createApp({ db, demoMode, algoTraderRoot: dir });
        const server = app.listen(0, '127.0.0.1');
        await new Promise((resolve, reject) => { server.once('listening', resolve); server.once('error', reject); });
        t.after(async () => {
            await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
            db.db.close();
            fs.rmSync(dir, { recursive: true, force: true });
        });
        return await (await fetch('http://127.0.0.1:' + server.address().port + '/')).text();
    }

    function bootstrap(html, demoMode, stored = {}) {
        const scriptStart = html.indexOf('<script>') + '<script>'.length;
        const scriptEnd = html.indexOf('</script>', scriptStart);
        const source = html.slice(scriptStart, scriptEnd).trim();
        assert.ok(source, 'the appearance bootstrap script is present');
        const root = { dataset: demoMode ? { demo: '1' } : {}, style: {} };
        const values = new Map(Object.entries(stored));
        vm.runInNewContext(source, {
            document: { documentElement: root },
            window: { matchMedia: () => ({ matches: true }) },
            matchMedia: () => ({ matches: true }),
            localStorage: { getItem: key => values.get(key) ?? null },
        });
        return root.dataset;
    }

    const demoHtml = await loadHtml(true);
    assert.match(demoHtml, /<html lang="en" data-demo="1">/);
    assert.doesNotMatch(demoHtml, /adsbygoogle|pagead2\.googlesyndication\.com/);
    assert.doesNotMatch(demoHtml, /id="adsense-consent"|adsense-consent/);
    assert.deepEqual({ ...bootstrap(demoHtml, true) }, { demo: '1', theme: 'miami', colorMode: 'dark', themeMode: 'dark' });
    assert.deepEqual({ ...bootstrap(demoHtml, true, { 'openstock.theme': 'knot', 'openstock.colorMode': 'light' }) },
        { demo: '1', theme: 'knot', colorMode: 'light', themeMode: 'light' });

    const normalHtml = await loadHtml(false);
    assert.doesNotMatch(normalHtml, /<html lang="en" data-demo="1">/);
    assert.doesNotMatch(normalHtml, /adsbygoogle|pagead2\.googlesyndication\.com|adsense-consent/);
    assert.deepEqual({ ...bootstrap(normalHtml, false) }, { theme: 'openstock', colorMode: 'system', themeMode: 'light' });
});

test('AdSense loads only when the document is marked as the demo', () => {
    const source = fs.readFileSync(path.join(__dirname, '..', 'www', 'modules', 'adsense.js'), 'utf8');
    const app = fs.readFileSync(path.join(__dirname, '..', 'www', 'app.js'), 'utf8');
    assert.match(source, /dataset\.demo !== '1'/);
    assert.match(source, /pagead2\.googlesyndication\.com\/pagead\/js\/adsbygoogle\.js\?client=ca-pub-8991457323732240/);
    assert.match(app, /loadDemoAdSense/);
    assert.doesNotMatch(app, /adsense-consent|mountAdSenseConsent/);
    assert.equal(fs.existsSync(path.join(__dirname, '..', 'www', 'modules', 'adsense-consent.js')), false);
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

test('demo.js defaults OPENSTOCK_TRUST_PROXY to 1 and honours an explicit value', () => {
    const source = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'demo.js'), 'utf8');
    assert.match(source, /OPENSTOCK_TRUST_PROXY:\s*process\.env\.OPENSTOCK_TRUST_PROXY\s*\?\?\s*'1'/);
    assert.doesNotMatch(source, /OPENSTOCK_TRUST_PROXY:\s*'1'/);
    const assignment = source.match(/OPENSTOCK_TRUST_PROXY:\s*([^,\n]+)/);
    assert.ok(assignment, 'demo.js sets OPENSTOCK_TRUST_PROXY');
    const resolve = (envValue) => {
        const process = { env: envValue === undefined ? {} : { OPENSTOCK_TRUST_PROXY: envValue } };
        return Function('process', `"use strict"; return (${assignment[1]});`)(process);
    };
    assert.equal(resolve(undefined), '1');
    assert.equal(resolve('0'), '0');
    assert.equal(resolve('1'), '1');
});
