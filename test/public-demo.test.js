'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { initDatabase } = require('../database/init');
const OpenStockDB = require('../database/db');
const { createApp } = require('../server');

async function demoServer(t) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openstock-public-demo-'));
    const file = path.join(dir, 'demo.db');
    initDatabase({ dbPath: file, seedDefaults: false, silent: true });
    const db = new OpenStockDB(file);
    const app = createApp({ db, demoMode: true, algoTraderRoot: dir });
    const server = await new Promise(resolve => {
        const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
    });
    t.after(() => {
        server.close();
        db.db.close();
        fs.rmSync(dir, { recursive: true, force: true });
    });
    return `http://127.0.0.1:${server.address().port}`;
}

test('a Cloudflare visitor cannot persist edits in the shared demo database', async t => {
    const base = await demoServer(t);
    const blocked = await fetch(`${base}/api/capital-events`, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            origin: base,
            'cf-connecting-ip': '203.0.113.40',
        },
        body: JSON.stringify({ event_type: 'DEPOSIT', amount_eur: 100, occurred_at: '2026-12-01' }),
    });
    assert.equal(blocked.status, 409);
    assert.match((await blocked.json()).error, /public demo is read-only/);
});

test('the local demo on loopback still accepts simulated journal writes', async t => {
    const base = await demoServer(t);
    const allowed = await fetch(`${base}/api/capital-events`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', origin: base },
        body: JSON.stringify({ event_type: 'DEPOSIT', amount_eur: 100, occurred_at: '2026-12-01' }),
    });
    assert.equal(allowed.status, 201);
});
