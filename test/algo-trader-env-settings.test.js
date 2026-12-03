const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { saveThetaDataKey, updatedEnvironmentText } = require('../server/algo-trader/env-settings');

test('ThetaData key updates preserve other settings and replace old aliases', () => {
    const result = updatedEnvironmentText(
        'ALPACA_MANUAL_API_KEY=dashboard-key\nTHETADATA_API_KEY=old\nTHETA_DATA_API_KEY=older\nOTHER=value\n',
        'new-theta-key',
    );

    assert.match(result, /ALPACA_MANUAL_API_KEY=dashboard-key/);
    assert.match(result, /OTHER=value/);
    assert.equal((result.match(/^THETA_DATA_API_KEY=/gm) || []).length, 1);
    assert.doesNotMatch(result, /^THETADATA_API_KEY=/m);
    assert.match(result, /OPENSTOCK_ENABLE_THETA_TIMER=1/);
});

test('saving the key creates a private env file and never returns the key', async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'openstock-theta-settings-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const envPath = path.join(root, 'nested', '.env');
    const secret = 'private-theta-key';

    const result = await saveThetaDataKey(envPath, secret);
    const content = await fs.readFile(envPath, 'utf8');
    const stat = await fs.stat(envPath);

    assert.equal(result, undefined);
    assert.match(content, /THETA_DATA_API_KEY="private-theta-key"/);
    assert.match(content, /OPENSTOCK_ENABLE_THETA_TIMER=1/);
    assert.equal(stat.mode & 0o777, 0o600);
});

test('saving an empty or unsafe ThetaData key is rejected', async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'openstock-theta-invalid-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const envPath = path.join(root, '.env');

    await assert.rejects(saveThetaDataKey(envPath, ''), { statusCode: 400 });
    await assert.rejects(saveThetaDataKey(envPath, 'bad\nOTHER=unsafe'), { statusCode: 400 });
    await assert.rejects(fs.stat(envPath), { code: 'ENOENT' });
});
