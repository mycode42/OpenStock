const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { buildDataStatus, envKeysPresent } = require('../server/algo-trader/data-status');

const SECRET = 'theta-secret-value-987';

function makeRoot(t, { envLine }) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openstock-data-status-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const root = path.join(dir, 'algo-trader');
    const theta = path.join(root, 'data', 'options', 'research', 'theta');
    fs.mkdirSync(path.join(theta, 'AAA'), { recursive: true });
    fs.mkdirSync(path.join(theta, 'BBB'), { recursive: true });
    fs.writeFileSync(path.join(theta, 'AAA', 'manifest.json'), JSON.stringify({ archive_complete: true }));
    fs.writeFileSync(path.join(theta, 'AAA', 'opening_manifest.json'), JSON.stringify({ archive_complete: true }));
    fs.writeFileSync(path.join(theta, 'BBB', 'manifest.json'), JSON.stringify({ archive_complete: false }));
    fs.writeFileSync(path.join(theta, 'pipeline_status.json'), JSON.stringify({
        phase: 'complete', end_date: '2026-10-29', symbols: 2, completed_at: '2026-10-30T10:00:00-04:00',
        updated_at: '2026-10-30T10:00:00-04:00', recent_pass_complete_at: '2026-10-30T09:00:00-04:00',
    }));
    const logs = path.join(root, 'data', 'algo', 'logs');
    fs.mkdirSync(logs, { recursive: true });
    fs.writeFileSync(path.join(logs, 'health.log'), 'ok line\nRuntimeError: cannot value holdings\n');
    fs.writeFileSync(path.join(logs, 'rotate.log'), 'rotated: none\n');
    fs.writeFileSync(path.join(logs, 'options-opening-capture.log'), 'Alpaca opening capture failed: API key missing\n');
    const envPath = path.join(dir, '.env');
    fs.writeFileSync(envPath, `OTHER=1\n${envLine}\n`);
    return { root, envPath };
}

test('the status reports progress, the cancel action while the key is present, and never the key value', async t => {
    const { root, envPath } = makeRoot(t, { envLine: `THETA_DATA_API_KEY=${SECRET}` });
    const status = await buildDataStatus({ root, envPath, now: new Date('2026-10-30T10:05:00-04:00') });

    assert.equal(status.theta.phase, 'complete');
    assert.equal(status.theta.eod_complete, 1);
    assert.equal(status.theta.opening_complete, 1);
    assert.equal(status.theta.symbols, 2);
    assert.equal(status.theta.key_present, true);
    assert.match(status.theta.action, /Cancel the ThetaData subscription/);
    assert.equal(JSON.stringify(status).includes(SECRET), false);
    const health = status.logs.find(log => log.name === 'health.log');
    assert.equal(health.last_error, 'RuntimeError: cannot value holdings');
    assert.equal(status.logs.some(log => log.name === 'options-opening-capture.log'), false);
});

test('a finished backfill with the key removed is hidden; missing or incomplete history still shows', async t => {
    const { root, envPath } = makeRoot(t, { envLine: 'THETA_DATA_API_KEY=' });
    const done = await buildDataStatus({ root, envPath, now: new Date() });
    assert.equal(done.theta, null);

    const incomplete = makeRoot(t, { envLine: 'THETA_DATA_API_KEY=' });
    fs.writeFileSync(path.join(incomplete.root, 'data', 'options', 'research', 'theta', 'pipeline_status.json'), JSON.stringify({ phase: 'eod', end_date: '2026-10-29', symbols: 2 }));
    const partial = await buildDataStatus({ root: incomplete.root, envPath: incomplete.envPath, now: new Date() });
    assert.equal(partial.theta.phase, 'eod');
    assert.equal(partial.theta.key_present, false);
});

test('a missing pipeline reports not started with no logs and no failure', async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openstock-data-status-empty-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const status = await buildDataStatus({ root: path.join(dir, 'algo-trader'), envPath: path.join(dir, '.env'), now: new Date() });
    assert.equal(status.theta.phase, 'not_started');
    assert.equal(status.theta.action, null);
    assert.deepEqual(status.logs, []);
});

test('the env parser reports configured history keys without exposing their values', () => {
    const values = envKeysPresent('THETADATA_API_KEY="abc"\nOTHER=zzz\n  THETA_DATA_API_KEY = def \nALPACA_MANUAL_API_KEY=key\nALPACA_MANUAL_API_SECRET=secret\n');
    assert.deepEqual(Object.keys(values).sort(), [
        'ALPACA_MANUAL_API_KEY', 'ALPACA_MANUAL_API_SECRET', 'THETADATA_API_KEY', 'THETA_DATA_API_KEY',
    ]);
    assert.deepEqual(values, {
        THETADATA_API_KEY: true,
        THETA_DATA_API_KEY: true,
        ALPACA_MANUAL_API_KEY: true,
        ALPACA_MANUAL_API_SECRET: true,
    });
});

test('the status shows whether Dashboard Alpaca history can start, without returning credentials', async t => {
    const dashboardKey = 'dashboard-key-value';
    const dashboardSecret = 'dashboard-secret-value';
    const { root, envPath } = makeRoot(t, {
        envLine: `ALPACA_MANUAL_API_KEY=${dashboardKey}\nALPACA_MANUAL_API_SECRET=${dashboardSecret}`,
    });
    const status = await buildDataStatus({ root, envPath, now: new Date('2026-10-30T10:05:00-04:00') });

    assert.equal(status.alpaca_history.credentials_present, true);
    assert.equal(status.alpaca_history.last_run_at, null);
    assert.equal(JSON.stringify(status).includes(dashboardKey), false);
    assert.equal(JSON.stringify(status).includes(dashboardSecret), false);
});

test('job logs are red only for a recent real failure, not for narrative words or empty error fields', async t => {
    const os = require('node:os');
    const fsSync = require('node:fs');
    const root = fsSync.mkdtempSync(path.join(os.tmpdir(), 'logs-'));
    const logDir = path.join(root, 'data', 'algo', 'logs');
    fsSync.mkdirSync(logDir, { recursive: true });
    fsSync.writeFileSync(path.join(logDir, 'calm.log'), 'Summary: all stitched gates failed\n{"intraday_error": null, "quote_errors": []}\nrun completed (0 errors)\n');
    fsSync.writeFileSync(path.join(logDir, 'broken.log'), 'ok start\n2026-11-09 10:00:00 ERROR [job] crashed\n');
    const { buildDataStatus } = require('../server/algo-trader/data-status');
    const status = await buildDataStatus({ root, envPath: path.join(root, 'missing.env') });
    const byName = Object.fromEntries(status.logs.map(row => [row.name, row]));
    assert.equal(byName['calm.log'].last_error, null);
    assert.match(byName['broken.log'].last_error, /ERROR/);
});

test('ThetaData job logs are listed until the history is complete, then hidden', async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'openstock-theta-logs-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const logs = path.join(root, 'data', 'algo', 'logs');
    fs.mkdirSync(logs, { recursive: true });
    for (const name of ['health.log', 'theta-pipeline.log', 'theta-recovery-2026-11-05.log']) fs.writeFileSync(path.join(logs, name), 'line\n');
    const theta = path.join(root, 'data', 'options', 'research', 'theta');
    fs.mkdirSync(theta, { recursive: true });
    const envPath = path.join(root, '.env');
    fs.writeFileSync(envPath, 'THETA_DATA_API_KEY=\n');

    fs.writeFileSync(path.join(theta, 'pipeline_status.json'), JSON.stringify({ phase: 'eod', end_date: '2026-10-29', symbols: 2 }));
    const running = await buildDataStatus({ root, envPath, now: new Date() });
    assert.deepEqual(running.logs.map(log => log.name), ['health.log', 'theta-pipeline.log', 'theta-recovery-2026-11-05.log']);

    fs.writeFileSync(path.join(theta, 'pipeline_status.json'), JSON.stringify({ phase: 'complete', end_date: '2026-10-29', symbols: 2 }));
    const done = await buildDataStatus({ root, envPath, now: new Date() });
    assert.deepEqual(done.logs.map(log => log.name), ['health.log']);
});
