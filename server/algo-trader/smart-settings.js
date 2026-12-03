'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');

const DEFAULT_SMART_SETTINGS = Object.freeze({ min_add_drop_from_last_buy_pct: 2 });
const MIN_ADD_DROP_PCT = 0.1;
const MAX_ADD_DROP_PCT = 2;

function smartSettingsPath(root) {
    return path.join(root, 'data', 'smart', 'strategy-settings.json');
}

function validateSmartSettings(value) {
    const drop = value?.min_add_drop_from_last_buy_pct;
    if (typeof drop !== 'number' || !Number.isFinite(drop) || drop < MIN_ADD_DROP_PCT || drop > MAX_ADD_DROP_PCT) {
        throw new Error(`min_add_drop_from_last_buy_pct must be between ${MIN_ADD_DROP_PCT} and ${MAX_ADD_DROP_PCT}`);
    }
    return { min_add_drop_from_last_buy_pct: drop };
}

async function readSmartSettings(root) {
    try {
        const value = JSON.parse(await fs.readFile(smartSettingsPath(root), 'utf8'));
        if (value?.version !== 1) throw new Error('Smart strategy settings have an unsupported version');
        return validateSmartSettings(value);
    } catch (error) {
        if (error.code === 'ENOENT') return { ...DEFAULT_SMART_SETTINGS };
        throw error;
    }
}

async function writeSmartSettings(root, nextValue, { expectedCurrent } = {}) {
    const next = validateSmartSettings({ min_add_drop_from_last_buy_pct: nextValue });
    const current = await readSmartSettings(root);
    if (expectedCurrent !== undefined && Math.abs(current.min_add_drop_from_last_buy_pct - expectedCurrent) > 1e-9) {
        const error = new Error('The Smart add setting changed after this proposal was checked. Check the pair again.');
        error.statusCode = 409;
        throw error;
    }
    const destination = smartSettingsPath(root);
    const temporary = `${destination}.${process.pid}.${Date.now()}.tmp`;
    await fs.mkdir(path.dirname(destination), { recursive: true, mode: 0o700 });
    try {
        const handle = await fs.open(temporary, 'wx', 0o600);
        try {
            await handle.writeFile(`${JSON.stringify({
                version: 1,
                ...next,
                updated_at: new Date().toISOString(),
            }, null, 2)}\n`, 'utf8');
            await handle.sync();
        } finally {
            await handle.close();
        }
        await fs.rename(temporary, destination);
    } catch (error) {
        await fs.rm(temporary, { force: true });
        throw error;
    }
    return next;
}

module.exports = { DEFAULT_SMART_SETTINGS, MIN_ADD_DROP_PCT, MAX_ADD_DROP_PCT, smartSettingsPath, readSmartSettings, writeSmartSettings };
