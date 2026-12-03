'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

const THETA_SETTING_NAMES = new Set(['THETA_DATA_API_KEY', 'THETADATA_API_KEY', 'OPENSTOCK_ENABLE_THETA_TIMER']);

function updatedEnvironmentText(current, thetaApiKey) {
    const kept = String(current || '').split(/\r?\n/).filter(line => {
        const match = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(line);
        return !match || !THETA_SETTING_NAMES.has(match[1]);
    });
    while (kept.length && !kept.at(-1)) kept.pop();
    kept.push(`THETA_DATA_API_KEY=${JSON.stringify(thetaApiKey)}`);
    kept.push('OPENSTOCK_ENABLE_THETA_TIMER=1');
    return `${kept.join('\n')}\n`;
}

async function saveThetaDataKey(envPath, value) {
    const key = String(value || '').trim();
    if (!key || key.length > 1024 || /[\u0000-\u001f\u007f]/.test(key)) {
        throw Object.assign(new Error('Enter a valid ThetaData API key.'), { statusCode: 400 });
    }

    let current = '';
    try { current = await fs.readFile(envPath, 'utf8'); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    const output = updatedEnvironmentText(current, key);
    const tempPath = `${envPath}.${randomUUID()}.tmp`;
    await fs.mkdir(path.dirname(envPath), { recursive: true, mode: 0o700 });
    try {
        await fs.writeFile(tempPath, output, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
        await fs.chmod(tempPath, 0o600);
        await fs.rename(tempPath, envPath);
        await fs.chmod(envPath, 0o600);
    } finally {
        await fs.rm(tempPath, { force: true });
    }
}

module.exports = { saveThetaDataKey, updatedEnvironmentText };
