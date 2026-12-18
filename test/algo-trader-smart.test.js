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
  assert.ok(payload.account.entry_pause_reasons.includes(
    'Add ALPACA_SMART_API_KEY, ALPACA_SMART_API_SECRET, ALPACA_SMART_ACCOUNT_ID to .env to connect the Smart paper account',
  ));
  assert.ok(payload.account.entry_pause_reasons.includes('Waiting for the first completed Smart 5-minute scan'));
  assert.deepEqual(payload.account.active_strategies, ['smart']);
  assert.equal(payload.account.universe_count, 2);
  assert.deepEqual(payload.performance.history, []);
  assert.deepEqual(payload.activity, []);
  assert.deepEqual(payload.research.history, []);
  assert.equal(payload.strategy_research.strategy_id, 'smart');
  assert.equal(payload.strategy_research.no_post_win_size_throttle, true);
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
    market_open: true,
    last_run_at: '2026-11-17',
    as_of: '2026-11-17',
    composite: 0.66,
    decisions: [
      { date: '2026-11-16', state: 'flat', composite: 0.31, order: null, submitted: false },
      {
        date: '2026-12-04', timestamp: '2026-12-04T14:50:00.000Z', state: 'cash', submitted: true,
        order: { symbol: 'SGOV', side: 'sell', qty: '25', limit_price: '100.35' },
      },
      {
        date: '2026-12-07', timestamp: '2026-12-07T14:50:00.000Z', state: 'cash', submitted: true,
        order: { symbol: 'SGOV', side: 'buy', qty: '8', limit_price: '100.59' },
      },
      {
        date: '2026-11-17', state: 'long', composite: 0.66, submitted: true,
        order: { symbol: 'SPCX', side: 'buy', qty: '350', limit_price: '101.25' },
      },
    ],
    positions: [{
      symbol: 'SPCX', qty: 350, avg_entry_price: 101.25, current_price: 102.5,
      market_value: 35875, unrealized_pl: 437.5, unrealized_plpc: 0.0123456,
    }],
    positions_as_of: '2026-11-17T20:05:00+00:00',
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
  assert.deepEqual(payload.positions, [{
    symbol: 'SPCX', qty: 350, avg_entry_price: 101.25, current_price: 102.5,
    market_value: 35875, unrealized_pl: 437.5, unrealized_plpc: 0.0123456,
  }]);
  assert.equal(payload.positions_as_of, '2026-11-17T20:05:00+00:00');
  assert.equal(payload.strategy_performance.status, 'ready');
  assert.equal(payload.strategy_performance.strategies[0].strategy, 'smart');
  assert.equal(payload.activity[0].kind, 'order');
  assert.equal(payload.activity[0].side, 'buy');
  assert.equal(payload.activity[0].status, 'submitted');
  assert.match(payload.activity[0].detail, /limit 101\.25/);
  assert.equal(payload.activity.some(item => item.kind === 'order' && item.at.startsWith('2026-12-04') && /\bSGOV\b/.test(item.title)), false);
  assert.equal(payload.activity.some(item => item.kind === 'order' && item.at.startsWith('2026-12-07') && /\bSGOV\b/.test(item.title)), true);
  assert.ok(payload.activity.some(item => item.kind === 'signal' && item.status === 'flat'));
  assert.equal(payload.research.history[0].date, '2026-11-17');
  assert.equal(payload.research.history[0].status, 'submitted');
  assert.equal(payload.research.history.length, 4);
  assert.ok(payload.research.history.some(item => item.order?.symbol === 'SGOV'));
  const compact = await buildSmartPayload(root, { includeHistory: false });
  assert.deepEqual(compact.performance.history, []);
  assert.equal(compact.performance.latest_snapshot.equity, 100000);
  assert.equal(compact.performance.metrics.equity, 100000);
});

test('Smart activity includes orders older than the recent decision window', async t => {
  withSmartAccount(t, ACCOUNT_ID);
  const root = await tempRoot(t);
  await fs.mkdir(path.join(root, 'data', 'smart'), { recursive: true });
  const decisions = Array.from({ length: 205 }, (_, index) => {
    const date = new Date(Date.UTC(2026, 0, index + 1)).toISOString().slice(0, 10);
    return {
      date,
      timestamp: `${date}T15:00:00.000Z`,
      state: 'flat',
      order: index === 0 ? { symbol: 'SPCX', side: 'buy', qty: '10', limit_price: '100' } : null,
      submitted: index === 0,
    };
  });
  await fs.writeFile(path.join(root, 'data', 'smart', 'state.json'), JSON.stringify({ decisions }));

  const payload = await buildSmartPayload(root, { includeHistory: false });
  const orders = payload.activity.filter(item => item.kind === 'order');

  assert.equal(orders.length, 1);
  assert.equal(orders[0].side, 'buy');
  assert.match(orders[0].title, /SPCX/);
});

test('the Smart settings mirror the candidate and paper runner thresholds', async () => {
  const source = await fs.readFile(path.join(REPO, 'algo-trader', 'smart', 'pullback_candidate.py'), 'utf8');
  const config = await fs.readFile(path.join(REPO, 'algo-trader', 'smart', 'config.py'), 'utf8');
  const scalar = name => {
    const match = source.match(new RegExp(`^${name}\\s*=\\s*([0-9_.]+)`, 'm'));
    assert.ok(match, `${name} missing from smart/config.py`);
    return Number(match[1].replace(/_/g, ''));
  };
  assert.equal(SMART_SETTINGS.strategy, 'smart');
  assert.equal(SMART_SETTINGS.entry_drawdown_max_pct, scalar('ENTRY_DRAWDOWN_MAX') * 100);
  assert.equal(SMART_SETTINGS.minimum_cycle_deployment_pct, scalar('MIN_CYCLE_DEPLOYMENT') * 100);
  assert.equal(SMART_SETTINGS.maximum_cycle_deployment_pct, scalar('MAX_CYCLE_DEPLOYMENT') * 100);
  assert.equal(SMART_SETTINGS.add_drop_from_last_buy_pct, scalar('MIN_ADD_DROP_FROM_LAST_BUY') * 100);
  assert.equal(SMART_SETTINGS.sideways_trim_fraction_pct, scalar('SIDEWAYS_SELL_FRACTION') * 100);
  assert.equal(SMART_SETTINGS.max_order_notional_usd, scalar('MAX_ORDER_NOTIONAL_USD'));
  assert.equal(SMART_SETTINGS.adverse_limit_allowance_bps, scalar('EXECUTION_SLIPPAGE_BPS'));
  assert.equal(SMART_SETTINGS.max_quote_spread_pct, scalar('MAX_QUOTE_SPREAD_PCT'));
  assert.equal(SMART_SETTINGS.post_win_size_throttle, false);
  assert.match(config, /UNIVERSE = \("SPCX", "ANT"\)/);
});
