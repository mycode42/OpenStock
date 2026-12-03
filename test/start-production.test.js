const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');
const { ensureEnvFile, shouldStartAlgoSetup } = require('../scripts/start-production');

test('production start provisions Algo Trader only on supported non-CI hosts', () => {
    assert.equal(shouldStartAlgoSetup({}, 'darwin'), true);
    assert.equal(shouldStartAlgoSetup({}, 'linux'), true);
    assert.equal(shouldStartAlgoSetup({}, 'win32'), false);
    assert.equal(shouldStartAlgoSetup({ CI: 'true' }, 'darwin'), false);
    assert.equal(shouldStartAlgoSetup({ CI: '1' }, 'linux'), false);
    assert.equal(shouldStartAlgoSetup({ OPENSTOCK_SKIP_ALGO_SETUP: '1' }, 'darwin'), false);
});

test('first production start creates only an empty private env file and never overwrites it', t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openstock-start-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const envFile = path.join(dir, '.env');
    assert.equal(ensureEnvFile(envFile), true);
    assert.equal(fs.readFileSync(envFile, 'utf8'), '');
    assert.equal(fs.statSync(envFile).mode & 0o777, 0o600);
    const configured = 'ALPACA_EQUITY_API_KEY=already-configured' + String.fromCharCode(10);
    fs.writeFileSync(envFile, configured);
    assert.equal(ensureEnvFile(envFile), false);
    assert.equal(fs.readFileSync(envFile, 'utf8'), configured);
});
