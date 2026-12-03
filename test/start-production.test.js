const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');
const { ensureEnvFile, shouldStartAlgoSetup, wslStartInvocation, withWslEnvironment, configuredEnvironment } = require('../scripts/start-production');

test('production start provisions Algo Trader only on supported non-CI hosts', () => {
    assert.equal(shouldStartAlgoSetup({}, 'darwin'), true);
    assert.equal(shouldStartAlgoSetup({}, 'linux'), true);
    assert.equal(shouldStartAlgoSetup({}, 'win32'), false);
    assert.equal(shouldStartAlgoSetup({ CI: 'true' }, 'darwin'), false);
    assert.equal(shouldStartAlgoSetup({ CI: '1' }, 'linux'), false);
    assert.equal(shouldStartAlgoSetup({ OPENSTOCK_SKIP_ALGO_SETUP: '1' }, 'darwin'), false);
    assert.equal(shouldStartAlgoSetup({ OPENSTOCK_SKIP_ALGO_SETUP: '1' }, 'win32'), false);
});

test('Windows production start delegates the whole app to WSL', () => {
    assert.deepEqual(wslStartInvocation('/mnt/c/Users/Trader/OpenStock'), {
        command: 'wsl.exe',
        args: ['--cd', '/mnt/c/Users/Trader/OpenStock', '--', 'bash', 'scripts/start-wsl.sh'],
    });
    const env = withWslEnvironment({ WSLENV: 'CUSTOM', PORT: '3030' });
    assert.equal(env.WSLENV.includes('CUSTOM'), true);
    assert.equal(env.WSLENV.includes('PORT'), true);
    assert.equal(env.WSLENV.includes('OPENSTOCK_CONFIG_FILE/p'), true);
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

test('production children inherit configured .env values while shell environment wins', t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openstock-configured-env-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const envFile = path.join(dir, '.env');
    fs.writeFileSync(envFile, 'ALPACA_EQUITY_API_KEY=paper-key\nALGO_PYTHON_BIN="/python/3.12"\nOVERRIDE=file\n');

    const env = configuredEnvironment(envFile, { OVERRIDE: 'shell' });

    assert.equal(env.ALPACA_EQUITY_API_KEY, 'paper-key');
    assert.equal(env.ALGO_PYTHON_BIN, '/python/3.12');
    assert.equal(env.OVERRIDE, 'shell');
});
