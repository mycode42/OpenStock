const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { initDatabase } = require('../database/init');
const OpenStockDB = require('../database/db');
const { createApp } = require('../server');
const { createRateLimiter } = require('../server/rate-limit');

function fakeResponse() {
    const headers = {};
    return {
        headers,
        statusCode: 200,
        body: null,
        set(name, value) { headers[name] = value; return this; },
        status(code) { this.statusCode = code; return this; },
        json(body) { this.body = body; return this; },
    };
}

test('the limiter lets a client through up to the limit, refuses the rest, and resets after the window', () => {
    let clock = 0;
    const limit = createRateLimiter({ windowMs: 1000, max: 3, now: () => clock });
    const req = { ip: '203.0.113.7' };
    const results = [];
    for (let i = 0; i < 5; i += 1) {
        const res = fakeResponse();
        let passed = false;
        limit(req, res, () => { passed = true; });
        results.push(passed ? 'next' : res.statusCode);
    }
    assert.deepEqual(results, ['next', 'next', 'next', 429, 429]);
    clock = 1500;
    const later = fakeResponse();
    let passed = false;
    limit(req, later, () => { passed = true; });
    assert.equal(passed, true);
});

test('each client has its own window', () => {
    const limit = createRateLimiter({ windowMs: 1000, max: 1, now: () => 0 });
    let first = false;
    limit({ ip: 'a' }, fakeResponse(), () => { first = true; });
    let second = false;
    limit({ ip: 'b' }, fakeResponse(), () => { second = true; });
    assert.equal(first && second, true);
});

test('a client that changes its forwarded address still counts against its socket address', () => {
    const socketKey = req => req.socket.remoteAddress;
    const limit = createRateLimiter({ windowMs: 1000, max: 2, now: () => 0, keyOf: socketKey });
    const results = [];
    for (const forwarded of ['1.1.1.1', '2.2.2.2', '3.3.3.3']) {
        const res = fakeResponse();
        let passed = false;
        limit({ ip: forwarded, socket: { remoteAddress: '127.0.0.1' } }, res, () => { passed = true; });
        results.push(passed ? 'next' : res.statusCode);
    }
    assert.deepEqual(results, ['next', 'next', 429]);
});

test('visitors behind the tunnel are told apart by their forwarded visitor address', () => {
    const visitorOf = req => req.get('cf-connecting-ip') || req.ip;
    const limit = createRateLimiter({ windowMs: 1000, max: 1, now: () => 0, keyOf: visitorOf });
    const seen = [];
    for (const visitor of ['203.0.113.1', '203.0.113.2']) {
        const req = { ip: '127.0.0.1', get: name => (name === 'cf-connecting-ip' ? visitor : undefined) };
        let passed = false;
        limit(req, fakeResponse(), () => { passed = true; });
        seen.push(passed);
    }
    assert.deepEqual(seen, [true, true]);
});

test('a forged Cloudflare visitor header is ignored unless a trusted proxy is in front of loopback', () => {
    const isTrustedProxySocket = (address) => {
        const value = String(address || '');
        return value === '127.0.0.1' || value === '::1' || value === '::ffff:127.0.0.1';
    };
    const visitorOf = (trustProxy) => (req) => {
        const socket = req.socket?.remoteAddress || 'unknown';
        if (trustProxy && isTrustedProxySocket(socket)) return req.get('cf-connecting-ip') || req.ip || socket;
        return socket;
    };
    const limit = createRateLimiter({ windowMs: 1000, max: 1, now: () => 0, keyOf: visitorOf(false) });
    const forged = visitor => ({
        ip: '198.51.100.9',
        socket: { remoteAddress: '198.51.100.9' },
        get: name => (name === 'cf-connecting-ip' ? visitor : undefined),
    });
    let first = false;
    limit(forged('203.0.113.1'), fakeResponse(), () => { first = true; });
    const second = fakeResponse();
    let passed = false;
    limit(forged('203.0.113.2'), second, () => { passed = true; });
    assert.equal(first, true);
    assert.equal(passed, false);
    assert.equal(second.statusCode, 429);

    const untrustedLoopback = createRateLimiter({ windowMs: 1000, max: 1, now: () => 0, keyOf: visitorOf(false) });
    const untrustedSeen = [];
    for (const visitor of ['203.0.113.1', '203.0.113.2']) {
        const req = {
            ip: '127.0.0.1',
            socket: { remoteAddress: '127.0.0.1' },
            get: name => (name === 'cf-connecting-ip' ? visitor : undefined),
        };
        let ok = false;
        untrustedLoopback(req, fakeResponse(), () => { ok = true; });
        untrustedSeen.push(ok);
    }
    assert.deepEqual(untrustedSeen, [true, false]);

    const loopback = createRateLimiter({ windowMs: 1000, max: 1, now: () => 0, keyOf: visitorOf(true) });
    const seen = [];
    for (const visitor of ['203.0.113.1', '203.0.113.2']) {
        const req = {
            ip: '127.0.0.1',
            socket: { remoteAddress: '127.0.0.1' },
            get: name => (name === 'cf-connecting-ip' ? visitor : undefined),
        };
        let ok = false;
        loopback(req, fakeResponse(), () => { ok = true; });
        seen.push(ok);
    }
    assert.deepEqual(seen, [true, true]);
});

async function demoServer(t, trustProxy) {
    const saved = process.env.OPENSTOCK_TRUST_PROXY;
    if (trustProxy) process.env.OPENSTOCK_TRUST_PROXY = '1';
    else delete process.env.OPENSTOCK_TRUST_PROXY;
    t.after(() => {
        if (saved === undefined) delete process.env.OPENSTOCK_TRUST_PROXY;
        else process.env.OPENSTOCK_TRUST_PROXY = saved;
    });
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openstock-rate-limit-'));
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

async function hitDemo(base, visitor) {
    const headers = visitor ? { 'cf-connecting-ip': visitor } : {};
    return fetch(`${base}/api/demo-status`, { headers });
}

test('without a trusted proxy, rotating a forged CF-Connecting-IP on loopback still shares one visitor limit', async t => {
    const base = await demoServer(t, false);
    let last;
    for (let i = 0; i < 241; i += 1) {
        last = await hitDemo(base, `203.0.113.${(i % 200) + 1}`);
    }
    assert.equal(last.status, 429);
});

test('with a trusted proxy, Cloudflare visitors on loopback are keyed by CF-Connecting-IP', async t => {
    const base = await demoServer(t, true);
    let last;
    for (let i = 0; i < 241; i += 1) {
        last = await hitDemo(base, '203.0.113.10');
    }
    assert.equal(last.status, 429);
    const other = await hitDemo(base, '203.0.113.11');
    assert.equal(other.status, 200);
});

test('with a trusted proxy, rotating forged CF-Connecting-IP headers still hit the 1,200 socket ceiling', async t => {
    const base = await demoServer(t, true);
    let lastOk;
    for (let i = 0; i < 1200; i += 1) {
        lastOk = await hitDemo(base, `198.51.${Math.floor(i / 250)}.${(i % 250) + 1}`);
        assert.equal(lastOk.status, 200);
    }
    let limited;
    for (let i = 1200; i < 1300; i += 1) {
        limited = await hitDemo(base, `198.51.${Math.floor(i / 250)}.${(i % 250) + 1}`);
    }
    assert.equal(limited.status, 429);
});
