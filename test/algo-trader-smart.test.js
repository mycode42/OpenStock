const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');
const { buildSmartPayload, SMART_SETTINGS } = require('../server/algo-trader/smart');

const ACCOUNT_ID = 'smart-test-account';
const REPO = path.join(__dirname, '..');

async function tempRoot(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'smart-payload-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.mkdir(path.join(root, 'data'), { recursive: true });
  return root;
}

function withSmartAccount(t, accountId) {
  const previous = process.env.ALPACA_SMART_ACCOUNT_ID;
  if (accountId === undefined) delete process.env.ALPACA_SMART_ACCOUNT_ID;
  else process.env.ALPACA_SMART_ACCOUNT_ID = accountId;
  t.after(() => {
    if (previous === undefined) delete process.env.ALPACA_SMART_ACCOUNT_ID;
    else process.env.ALPACA_SMART_ACCOUNT_ID = previous;
  });
}

function writeSmartSnapshots(root, accountId, rows) {
  const database = new Database(path.join(root, 'data', 'algo_state.sqlite3'));
  database.exec(`CREATE TABLE IF NOT EXISTS account_snapshots (
    id INTEGER PRIMARY KEY AUTOINCREMENT, trading_mode TEXT NOT NULL, account_id TEXT NOT NULL,
    snapshot_kind TEXT NOT NULL, market_day TEXT NOT NULL, taken_at TEXT NOT NULL, equity REAL NOT NULL,
    payload_json TEXT NOT NULL, UNIQUE (trading_mode, account_id, snapshot_kind, taken_at))`);
  const insert = database.prepare(`INSERT INTO account_snapshots
    (trading_mode, account_id, snapshot_kind, market_day, taken_at, equity, payload_json) VALUES (?, ?, ?, ?, ?, ?, ?)`);
  for (const row of rows) {
    insert.run('smart', accountId, row.snapshot_kind, row.date, row.timestamp, row.equity, JSON.stringify(row));
  }
  database.close();
}

test('with no state and no snapshots the Smart payload is empty but valid', async t => {
  withSmartAccount(t, undefined);
  const root = await tempRoot(t);
  const payload = await buildSmartPayload(root);

  assert.equal(payload.account_type, 'smart');
  assert.equal(payload.account.mode, 'paper');
  assert.equal(payload.account.entries_paused, true);
  assert.ok(payload.account.entry_pause_reasons.includes('No Smart account is configured'));
  assert.ok(payload.account.entry_pause_reasons.includes('No Smart decision has been recorded yet'));
  assert.deepEqual(payload.account.active_strategies, ['smart_factor']);
  assert.equal(payload.account.universe_count, 1);
  assert.deepEqual(payload.performance.history, []);
  assert.deepEqual(payload.activity, []);
  assert.deepEqual(payload.research.history, []);
  assert.equal(payload.strategy_performance.status, 'empty');
  assert.deepEqual(payload.settings_readonly_fields, Object.keys(SMART_SETTINGS));
  assert.equal(payload.settings.read_only, true);
});

test('a state file with decisions and an order fills activity, research history, and the snapshot series', async t => {
  withSmartAccount(t, ACCOUNT_ID);
  const root = await tempRoot(t);
  await fs.mkdir(path.join(root, 'data', 'smart'), { recursive: true });
  await fs.writeFile(path.join(root, 'data', 'smart', 'state.json'), JSON.stringify({
    state: 'long',
    as_of: '2026-11-17',
    composite: 0.66,
    decisions: [
      { date: '2026-11-16', state: 'flat', composite: 0.31, order: null, submitted: false },
      {
        date: '2026-11-17', state: 'long', composite: 0.66, submitted: true,
        order: { symbol: 'SPCX', side: 'buy', qty: '350', limit_price: '101.25' },
      },
    ],
  }));
  writeSmartSnapshots(root, ACCOUNT_ID, [{
    date: '2026-11-17', timestamp: '2026-11-17T20:00:00+00:00', snapshot_kind: 'intraday',
    equity: 100000, cash: 65000, invested: 35000, position_count: 1, daily_pnl: 0, daily_pnl_pct: 0,
  }]);

  const payload = await buildSmartPayload(root);

  assert.equal(payload.account.last_scan_at, '2026-11-17');
  assert.equal(payload.account.regime, 'long');
  assert.equal(payload.account.last_scan_status, 'ok');
  assert.equal(payload.performance.metrics.equity, 100000);
  assert.equal(payload.performance.history.length, 1);
  assert.equal(payload.strategy_performance.status, 'ready');
  assert.equal(payload.strategy_performance.strategies[0].strategy, 'smart_factor');
  assert.equal(payload.activity[0].kind, 'order');
  assert.equal(payload.activity[0].status, 'submitted');
  assert.match(payload.activity[0].detail, /limit 101\.25/);
  assert.ok(payload.activity.some(item => item.kind === 'signal' && item.status === 'flat'));
  assert.equal(payload.research.history[0].date, '2026-11-17');
  assert.equal(payload.research.history[0].status, 'submitted');
  assert.equal(payload.research.history.length, 2);
  const compact = await buildSmartPayload(root, { includeHistory: false });
  assert.deepEqual(compact.performance.history, []);
  assert.equal(compact.performance.latest_snapshot.equity, 100000);
  assert.equal(compact.performance.metrics.equity, 100000);
});

test('the Smart settings mirror the values in algo-trader/smart/config.py', async () => {
  const source = await fs.readFile(path.join(REPO, 'algo-trader', 'smart', 'config.py'), 'utf8');
  const scalar = name => {
    const match = source.match(new RegExp(`^${name}\\s*=\\s*([0-9_.]+)`, 'm'));
    assert.ok(match, `${name} missing from smart/config.py`);
    return Number(match[1].replace(/_/g, ''));
  };
  assert.equal(SMART_SETTINGS.enter_score, scalar('ENTER_SCORE'));
  assert.equal(SMART_SETTINGS.exit_score, scalar('EXIT_SCORE'));
  assert.equal(SMART_SETTINGS.target_weight, scalar('TARGET_WEIGHT'));
  assert.equal(SMART_SETTINGS.order_band_bps, scalar('ORDER_BAND_BPS'));
  assert.equal(SMART_SETTINGS.max_order_notional_usd, scalar('MAX_ORDER_NOTIONAL_USD'));
  assert.equal(SMART_SETTINGS.percentile_window, scalar('PERCENTILE_WINDOW'));
  assert.equal(SMART_SETTINGS.min_percentile_observations, scalar('MIN_PERCENTILE_OBSERVATIONS'));
  assert.equal(SMART_SETTINGS.min_factors_available, scalar('MIN_FACTORS_AVAILABLE'));
  assert.match(source, /UNIVERSE = \("SPCX",\)/);
});
