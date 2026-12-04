#!/usr/bin/env node

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync, spawn, spawnSync } = require('node:child_process');
const { configFilePath } = require('../lib/paths');

const ROOT = path.resolve(__dirname, '..');

function shouldStartAlgoSetup(env = process.env, platform = process.platform) {
    const ci = ['1', 'true', 'yes'].includes(String(env.CI || '').toLowerCase());
    return ['linux', 'darwin'].includes(platform) && !ci && env.OPENSTOCK_SKIP_ALGO_SETUP !== '1';
}

function wslStartInvocation(wslRoot) {
    return { command: 'wsl.exe', args: ['--cd', wslRoot, '--', 'bash', 'scripts/start-wsl.sh'] };
}

function withAlgoPython(env = process.env, platform = process.platform) {
    if (env.ALGO_TRADER_PYTHON) return env;
    const interpreter = platform === 'win32'
        ? path.join(ROOT, 'algo-trader', '.venv', 'Scripts', 'python.exe')
        : path.join(ROOT, 'algo-trader', '.venv', 'bin', 'python');
    if (!fs.existsSync(interpreter)) return env;
    return { ...env, ALGO_TRADER_PYTHON: interpreter };
}

function ensureEnvFile(filePath = configFilePath()) {
    try {
        const fd = fs.openSync(filePath, 'wx', 0o600);
        fs.closeSync(fd);
        return true;
    } catch (error) {
        if (error.code === 'EEXIST') return false;
        throw error;
    }
}

function configuredEnvironment(filePath = configFilePath(), env = process.env) {
    const dotenv = require('dotenv');
    const fileValues = dotenv.parse(fs.readFileSync(filePath, 'utf8'));
    return { ...fileValues, ...env };
}

function runMacAlgoSetupBeforeWeb({ env = process.env, spawnSyncImpl = spawnSync, log = console.log, error = console.error } = {}) {
    log('Setting up Algo Trader dependencies and macOS services before starting the dashboard...');
    const result = spawnSyncImpl('/bin/bash', ['algo-trader/scripts/setup.sh'], {
        cwd: ROOT,
        env,
        stdio: 'inherit',
    });
    if (result.error) {
        error('Algo Trader setup could not start: ' + result.error.message);
        return { ok: false, exitCode: 1 };
    }
    if (result.status !== 0) {
        const code = result.status ?? 1;
        error(`Algo Trader setup failed (exit ${code}); rerun npm start after resolving the issue.`);
        return { ok: false, exitCode: code };
    }
    log('Algo Trader dependencies and macOS services are ready.');
    return { ok: true, exitCode: 0 };
}

function withWslEnvironment(env = process.env) {
    const transfer = [
        'CI', 'OPENSTOCK_SKIP_ALGO_SETUP', 'PORT', 'OPENSTOCK_CONFIG_FILE/p',
        'DATABASE_PATH/p', 'ALGO_TRADER_ROOT/p', 'ALGO_PYTHON_BIN', 'POETRY_VERSION',
        'ALPACA_MANUAL_API_KEY', 'ALPACA_MANUAL_API_SECRET', 'ALPACA_MANUAL_ACCOUNT_ID',
        'ALPACA_MANUAL_BASE_URL', 'ALPACA_EQUITY_API_KEY', 'ALPACA_EQUITY_API_SECRET',
        'ALPACA_EQUITY_ACCOUNT_ID', 'ALPACA_EQUITY_BASE_URL', 'ALPACA_SMART_API_KEY',
        'ALPACA_SMART_API_SECRET', 'ALPACA_SMART_ACCOUNT_ID', 'ALPACA_SMART_BASE_URL',
        'ALPACA_MOMENTUM_API_KEY', 'ALPACA_MOMENTUM_API_SECRET', 'ALPACA_MOMENTUM_ACCOUNT_ID',
        'ALPACA_MOMENTUM_BASE_URL', 'ALPACA_OPTIONS_API_KEY', 'ALPACA_OPTIONS_API_SECRET',
        'ALPACA_OPTIONS_ACCOUNT_ID', 'ALPACA_OPTIONS_BASE_URL', 'ALPACA_ALLOW_LIVE',
        'OPENSTOCK_ORDER_TOKEN', 'OPENSTOCK_ENABLE_LLM_TIMERS', 'OPENSTOCK_ENABLE_THETA_TIMER',
        'LLM_PROVIDER', 'OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'GROQ_API_KEY',
        'DEEPSEEK_API_KEY', 'GOOGLE_API_KEY', 'GIGACHAT_API_KEY', 'XAI_API_KEY',
        'THETA_DATA_API_KEY', 'THETADATA_API_KEY',
    ];
    const existing = String(env.WSLENV || '').split(':').filter(Boolean);
    const names = new Set(existing.map(item => item.split('/')[0]));
    const WSLENV = [...existing, ...transfer.filter(item => !names.has(item.split('/')[0]))].join(':');
    return { ...env, WSLENV };
}

function startInWsl() {
    let wslRoot;
    try {
        wslRoot = execFileSync('wsl.exe', ['-e', 'wslpath', '-a', ROOT], { encoding: 'utf8', windowsHide: true }).trim();
    } catch (error) {
        console.error('OpenStock on Windows runs inside WSL 2. Install WSL with a Linux distribution, then retry npm start. ' + error.message);
        process.exitCode = 1;
        return;
    }
    const invocation = wslStartInvocation(wslRoot);
    const child = spawn(invocation.command, invocation.args, {
        cwd: ROOT,
        env: withWslEnvironment(process.env),
        stdio: 'inherit',
        windowsHide: true,
    });
    child.once('error', error => {
        console.error('OpenStock could not start in WSL. Install WSL 2 and a Linux distribution, then retry npm start. ' + error.message);
        process.exitCode = 1;
    });
    child.once('exit', code => { process.exitCode = code ?? 1; });
    process.on('SIGINT', () => child.kill('SIGINT'));
    process.on('SIGTERM', () => child.kill('SIGTERM'));
}

function startManagedAlgoProcess(name, executable, args, options) {
    let child = null;
    let restartTimer = null;
    let stopping = false;
    const launch = () => {
        if (stopping) return;
        child = spawn(executable, args, options);
        child.once('spawn', () => console.log(`Algo Trader ${name} service started (pid ${child.pid}).`));
        child.once('error', error => console.error(`Algo Trader ${name} service could not start: ${error.message}`));
        child.once('close', (code, signal) => {
            if (stopping) return;
            console.error(`Algo Trader ${name} service stopped (exit ${code ?? signal}); restarting in 15 seconds.`);
            restartTimer = setTimeout(launch, 15_000);
        });
    };
    launch();
    return signal => {
        stopping = true;
        if (restartTimer) clearTimeout(restartTimer);
        if (child && child.exitCode === null) child.kill(signal);
    };
}

function startWslAlgoProcesses(env) {
    const algoRoot = path.join(ROOT, 'algo-trader');
    const python = path.join(algoRoot, '.venv', 'bin', 'python');
    const serviceEnv = { ...env, ALGO_TRADER_PYTHON: python, PYTHONUNBUFFERED: '1' };
    const options = { cwd: algoRoot, env: serviceEnv, stdio: 'inherit' };
    return [
        startManagedAlgoProcess('equity', python, [
            'scripts/wait_for_credentials.py', '--service', 'equity', '--', python, '-m', 'portfolio.daemon', '--mode', 'algo',
        ], options),
        startManagedAlgoProcess('options', python, [
            'scripts/wait_for_credentials.py', '--service', 'options', '--', python, '-m', 'options.daemon',
            '--submit', '--interval-seconds', '900', '--opening-delay-minutes', '10', '--entry-cutoff-minutes', '15',
        ], options),
        startManagedAlgoProcess('scheduler', python, [
            'scripts/launchd_scheduler.py', '--root', algoRoot, '--env-file', configFilePath(),
        ], options),
    ];
}

function start() {
    const ci = ['1', 'true', 'yes'].includes(String(process.env.CI || '').toLowerCase());
    let runtimeEnv = process.env;
    if (!ci && process.platform === 'win32') {
        // Enter WSL even on the first run so its launcher can provision the
        // Linux runtime before npm start creates the initial .env and exits.
        startInWsl();
        return;
    }
    if (!ci) {
        const envFile = configFilePath();
        let createdEnvFile = false;
        try {
            createdEnvFile = ensureEnvFile(envFile);
            if (createdEnvFile) console.log('Created an empty .env with private file permissions.');
        } catch (error) {
            console.error('Could not prepare .env: ' + error.message);
            process.exitCode = 1;
            return;
        }
        if (createdEnvFile) {
            console.log('OpenStock is ready for setup. Add your paper account credentials to .env, save it, then run npm start again.');
            return;
        }
        let env;
        try {
            env = configuredEnvironment(envFile, process.env);
        } catch (error) {
            console.error('Could not read the OpenStock environment file: ' + error.message);
            process.exitCode = 1;
            return;
        }
        runtimeEnv = withAlgoPython(env);
    }

    const shouldSetupAlgo = shouldStartAlgoSetup(process.env, process.platform);
    if (shouldSetupAlgo && process.platform === 'darwin') {
        const setupResult = runMacAlgoSetupBeforeWeb({ env: runtimeEnv });
        if (!setupResult.ok) {
            process.exitCode = setupResult.exitCode;
            return;
        }
        // Setup creates the virtual environment. Give the web process its
        // absolute interpreter so its first account and universe requests can
        // never race Poetry installing the Python dependencies.
        runtimeEnv = withAlgoPython(runtimeEnv, process.platform);
    }

    console.log('Starting the OpenStock production web app...');
    const web = spawn(process.execPath, ['server.js'], { cwd: ROOT, env: runtimeEnv, stdio: 'inherit' });
    let setup = null;
    const managedStops = [];
    if (shouldSetupAlgo && process.platform !== 'darwin') {
        console.log('Starting Algo Trader dependency setup alongside the website; services start after setup completes...');
        setup = spawn('/bin/bash', ['algo-trader/scripts/setup.sh'], { cwd: ROOT, env: runtimeEnv, stdio: 'inherit' });
        setup.once('error', error => console.error('Algo Trader setup could not start: ' + error.message));
        setup.once('exit', code => {
            if (code === 0) {
                console.log('Algo Trader dependency setup completed.');
                if (process.env.OPENSTOCK_WSL === '1' && web.exitCode === null) {
                    managedStops.push(...startWslAlgoProcesses(runtimeEnv));
                    console.log('WSL Algo Trader services and the New York time scheduler are running with npm start.');
                }
            }
            else console.error('Algo Trader setup failed (exit ' + code + '); the website will remain available. Rerun npm start after resolving the issue.');
            if (web.exitCode !== null) process.exitCode = web.exitCode ?? code ?? 0;
        });
    } else if (!shouldSetupAlgo && process.env.OPENSTOCK_SKIP_ALGO_SETUP === '1') {
        console.log('OPENSTOCK_SKIP_ALGO_SETUP=1: starting the web app only.');
    } else if (!shouldSetupAlgo) {
        console.log('CI detected: starting the web app only; CI installs and tests Algo Trader dependencies separately.');
    }

    const stop = signal => {
        if (web.exitCode === null) web.kill(signal);
        if (setup && setup.exitCode === null) setup.kill(signal);
        for (const stopService of managedStops) stopService(signal);
    };
    process.on('SIGINT', () => stop('SIGINT'));
    process.on('SIGTERM', () => stop('SIGTERM'));
    web.once('error', error => {
        console.error('OpenStock web app could not start: ' + error.message);
        process.exitCode = 1;
    });
    web.once('exit', code => {
        if (!setup || setup.exitCode !== null) {
            for (const stopService of managedStops) stopService('SIGTERM');
            process.exitCode = code ?? 1;
        }
    });
}

if (require.main === module) start();

module.exports = { ensureEnvFile, shouldStartAlgoSetup, wslStartInvocation, withWslEnvironment, withAlgoPython, configuredEnvironment, runMacAlgoSetupBeforeWeb };
