const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { equityDefaultsPath, equityRuntimePath, loadSettings, writeSettings } = require('../server/algo-trader/settings');

const REPO = path.resolve(__dirname, '..', 'algo-trader');

async function fixtureRoot(t) {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'algo-settings-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    await fs.mkdir(path.join(root, 'portfolio'), { recursive: true });
    for (const name of ['algo-strategy-config.default.json', 'algo-strategy-rules.json']) {
        await fs.copyFile(path.join(REPO, 'portfolio', name), path.join(root, 'portfolio', name)).catch(() => {});
    }
    return root;
}

test('live settings fall back to the tracked defaults, and a write goes to the untracked runtime file', async t => {
    const root = await fixtureRoot(t);
    const defaults = JSON.parse(await fs.readFile(equityDefaultsPath(root), 'utf8'));
    const loaded = await loadSettings(root);
    assert.deepEqual(loaded, defaults);

    const changed = structuredClone(loaded);
    changed.strategies.swing_llm_driven.minimum_confidence = 81;
    await writeSettings(root, changed);

    const tracked = JSON.parse(await fs.readFile(equityDefaultsPath(root), 'utf8'));
    assert.deepEqual(tracked, defaults);
    const runtime = JSON.parse(await fs.readFile(equityRuntimePath(root), 'utf8'));
    assert.deepEqual(runtime, changed);
    assert.deepEqual(await loadSettings(root), changed);
});

test('an older apply that edited the tracked defaults file is copied into the runtime overlay once', async t => {
    const root = await fixtureRoot(t);
    const defaults = JSON.parse(await fs.readFile(equityDefaultsPath(root), 'utf8'));
    const edited = structuredClone(defaults);
    edited.strategies.swing_momentum.max_position_pct = 0.03;
    await fs.writeFile(equityDefaultsPath(root), `${JSON.stringify(edited, null, 2)}\n`);

    const loaded = await loadSettings(root);
    assert.equal(loaded.strategies.swing_momentum.max_position_pct, 0.03);
    const runtime = JSON.parse(await fs.readFile(equityRuntimePath(root), 'utf8'));
    assert.equal(runtime.strategies.swing_momentum.max_position_pct, 0.03);
});
