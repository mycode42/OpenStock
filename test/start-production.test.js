const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');
const { ensureEnvFile, shouldStartAlgoSetup, wslStartInvocation, withWslEnvironment, configuredEnvironment, runMacAlgoSetupBeforeWeb } = require('../scripts/start-production');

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
    fs.writeFileSync(envFile, 'ALPACA_EQUITY_API_KEY=paper-key\nALPACA_SMART_API_KEY=smart-key\nALGO_PYTHON_BIN="/python/3.12"\nOVERRIDE=file\n');

    const env = configuredEnvironment(envFile, { OVERRIDE: 'shell' });

    assert.equal(env.ALPACA_EQUITY_API_KEY, 'paper-key');
    assert.equal(env.ALPACA_SMART_API_KEY, 'smart-key');
    assert.equal(env.ALGO_PYTHON_BIN, '/python/3.12');
    assert.equal(env.OVERRIDE, 'shell');
});

test('macOS production setup must succeed before the dashboard can start', () => {
    const events = [];
    const setupResult = runMacAlgoSetupBeforeWeb({
        env: { ALPACA_EQUITY_API_KEY: 'equity-configured', ALPACA_SMART_API_KEY: 'smart-configured' },
        spawnSyncImpl: (command, args, options) => {
            events.push('setup');
            assert.equal(command, '/bin/bash');
            assert.deepEqual(args, ['algo-trader/scripts/setup.sh']);
            assert.equal(options.env.ALPACA_EQUITY_API_KEY, 'equity-configured');
            assert.equal(options.env.ALPACA_SMART_API_KEY, 'smart-configured');
            assert.equal(options.stdio, 'inherit');
            return { status: 0 };
        },
        log: () => {},
        error: () => {},
    });
    if (setupResult.ok) events.push('dashboard');

    assert.deepEqual(events, ['setup', 'dashboard']);
    assert.deepEqual(setupResult, { ok: true, exitCode: 0 });
});

test('macOS production start stops with a visible setup failure instead of opening a partial dashboard', () => {
    const errors = [];
    const setupResult = runMacAlgoSetupBeforeWeb({
        spawnSyncImpl: () => ({ status: 1 }),
        log: () => {},
        error: message => errors.push(message),
    });

    assert.deepEqual(setupResult, { ok: false, exitCode: 1 });
    assert.match(errors[0], /Algo Trader setup failed/);
});
