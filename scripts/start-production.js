#!/usr/bin/env node

const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const dotenv = require('dotenv');
const { configFilePath } = require('../lib/paths');

const ROOT = path.resolve(__dirname, '..');

function shouldStartAlgoSetup(env = process.env, platform = process.platform) {
    const ci = ['1', 'true', 'yes'].includes(String(env.CI || '').toLowerCase());
    return ['linux', 'darwin'].includes(platform) && !ci && env.OPENSTOCK_SKIP_ALGO_SETUP !== '1';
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
    const fileValues = dotenv.parse(fs.readFileSync(filePath, 'utf8'));
    return { ...fileValues, ...env };
}

function hasManualCredentials(env = {}) {
    return Boolean(String(env.ALPACA_MANUAL_API_KEY || '').trim()
        && String(env.ALPACA_MANUAL_API_SECRET || '').trim());
}

function start() {
    const ci = ['1', 'true', 'yes'].includes(String(process.env.CI || '').toLowerCase());
    let runtimeEnv = process.env;
    if (!ci) {
        const envFile = configFilePath();
        try {
            if (ensureEnvFile(envFile)) console.log('Created an empty .env with private file permissions.');
        } catch (error) {
            console.error('Could not prepare .env: ' + error.message);
            process.exitCode = 1;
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
        runtimeEnv = env;
        if (!hasManualCredentials(env)) {
            console.log('OpenStock is ready for setup. Add ALPACA_MANUAL_API_KEY and ALPACA_MANUAL_API_SECRET to .env, save the file, then run npm start again. Use paper credentials for this setup.');
            return;
        }
    }

    console.log('Starting the OpenStock production web app...');
    const web = spawn(process.execPath, ['server.js'], { cwd: ROOT, env: runtimeEnv, stdio: 'inherit' });
    let setup = null;
    if (shouldStartAlgoSetup()) {
        console.log('Starting Algo Trader dependency setup and OS services in parallel with the website...');
        setup = spawn('/bin/bash', ['algo-trader/scripts/setup.sh'], { cwd: ROOT, env: runtimeEnv, stdio: 'inherit' });
        setup.once('error', error => console.error('Algo Trader setup could not start: ' + error.message));
        setup.once('exit', code => {
            if (code === 0) console.log('Algo Trader setup and service startup completed.');
            else console.error('Algo Trader setup failed (exit ' + code + '); the website will remain available. Rerun npm start after resolving the issue.');
            if (web.exitCode !== null) process.exitCode = web.exitCode ?? code ?? 0;
        });
    } else if (process.platform === 'win32') {
        console.warn('Automatic Algo Trader services require Linux/systemd or macOS/launchd; starting the web app only.');
    } else if (process.env.OPENSTOCK_SKIP_ALGO_SETUP === '1') {
        console.log('OPENSTOCK_SKIP_ALGO_SETUP=1: starting the web app only.');
    } else {
        console.log('CI detected: starting the web app only; CI installs and tests Algo Trader dependencies separately.');
    }

    const stop = signal => {
        if (web.exitCode === null) web.kill(signal);
        if (setup && setup.exitCode === null) setup.kill(signal);
    };
    process.on('SIGINT', () => stop('SIGINT'));
    process.on('SIGTERM', () => stop('SIGTERM'));
    web.once('error', error => {
        console.error('OpenStock web app could not start: ' + error.message);
        process.exitCode = 1;
    });
    web.once('exit', code => {
        if (!setup || setup.exitCode !== null) process.exitCode = code ?? 1;
    });
}

if (require.main === module) start();

module.exports = { ensureEnvFile, shouldStartAlgoSetup, configuredEnvironment, hasManualCredentials };
