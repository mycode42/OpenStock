const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const Database = require('better-sqlite3');
const registerAlgoTraderRoutes = require('../server/routes/algo-trader');
const { checkSmartPair } = require('../server/algo-trader/smart-candidates');
const { writeSmartSettings } = require('../server/algo-trader/smart-settings');

const optionsDefaults = {
  enabled: true,
  market_data_feed: 'opra',
  max_quote_age_seconds: 120,
  max_quote_spread_pct: 0.25,
  min_open_interest: 100,
  rate: 0.04,
  dividend_yield: 0.015,
  assignment_extrinsic_threshold: 0.02,
  dividends: {},
  regime_risk_multipliers: { range_bound: 1, trending_up: 0.75, trending_down: 0.5, unknown: 0 },
  costs: { commission_per_contract_usd: 0.65, slippage_per_contract_usd: 5 },
  risk: {
    max_risk_per_trade_pct: 0.005, max_total_defined_risk_pct: 0.1, max_open_structures: 3,
    max_entries_per_day: 2, max_daily_loss_pct: 0.02, max_contracts_per_trade: 1,
    max_delta_notional_pct: 0.75, max_vega_per_vol_point_pct: 0.01,
    max_gamma_1pct_loss_pct: 0.005, max_theta_loss_per_day_pct: 0.001,
    max_assignment_shares: 200, max_margin_pct: 0.15, stress_spot_shocks: [0.05, 0.1], stress_iv_shock: 0.1,
  },
  vrp: {
    enabled: true, underlying: 'SPY', min_dte: 25, max_dte: 45, min_iv_minus_rv: 0.04,
    realized_lookback_sessions: 20, short_delta_min: 0.1, short_delta_max: 0.2,
    wing_delta_max: 0.07, allowed_regimes: ['range_bound', 'trending_up', 'trending_down'], max_entries_per_day: 1,
  },
  llm_driven: {
    enabled: true, min_llm_confidence: 0.6, min_dte: 3, max_dte: 35,
    max_spread_pct: 0.2,
  },
  directional_overlay: {
    enabled: false, underlying: 'SPY', min_dte: 25, max_dte: 60, target_dte: 40,
    long_delta: 0.5, short_delta: 0.25, min_signal_confidence: 0.6, max_spread_pct: 0.2, min_open_interest: 100,
  },
  long_volatility: { max_iv_to_realized_ratio: null },
};

function routeHandlers(root, locals = {}, env = process.env, fetchImpl = fetch) {
  const handlers = {};
  const app = {
    locals,
    get: (route, handler) => { handlers[`GET ${route}`] = handler; },
    put: (route, handler) => { handlers[`PUT ${route}`] = handler; },
    post: (route, handler) => { handlers[`POST ${route}`] = handler; },
    delete: (route, handler) => { handlers[`DELETE ${route}`] = handler; },
  };
  registerAlgoTraderRoutes({ app, root, env, fetchImpl });
  return handlers;
}

test('Smart setting application requires the order token and never applies from demo mode', async t => {
  const root = await fixture(t);
  const smartData = path.join(root, 'data', 'smart');
  await fs.mkdir(smartData, { recursive: true });
  await fs.writeFile(path.join(smartData, 'state.json'), JSON.stringify({
    last_processed_bar: '2026-12-03T16:00:00Z',
    position: { symbol: 'SPCX', last_buy_price: 100, last_buy_date: '2026-12-01' },
    decisions: [],
  }));
  const pair = await checkSmartPair(root, {
    entry: { symbol: 'SPCX', chart_range: '1D', timestamp: '2026-12-03T17:00:00Z', price: 99.7 },
    exit: { symbol: 'SPCX', chart_range: '1D', timestamp: '2026-12-03T18:00:00Z', price: 101 },
  }, {
    candidateEvaluator: async (_root, input) => input.kind === 'entry'
      ? {
        status: 'matched', evaluated_bar_at: '2026-12-03T17:00:00Z', evaluated_price: 99.7,
        parameters: { reference_sessions: 20, entry_drawdown_min_pct: 6.72, entry_drawdown_max_pct: 26.61, session_range_location_max_pct: 50 },
      }
      : { status: 'matched', sell_signal: 'sideways_trim', evaluated_price: 101, sell_targets: { sideways_trim: 100.697, full_exit: 104.685 } },
  });
  assert.ok(pair.execution_analysis.proposal);

  const env = { OPENSTOCK_ORDER_TOKEN: 'test-order-token' };
  const handlers = routeHandlers(root, {}, env);
  const invalid = response();
  await handlers['POST /api/algo-trader/smart-research/apply-proposal']({
    body: { pair_check_id: pair.id }, headers: { 'x-openstock-order-token': 'wrong' },
  }, invalid);
  assert.equal(invalid.statusCode, 401);

  const applied = response();
  await handlers['POST /api/algo-trader/smart-research/apply-proposal']({
    body: { pair_check_id: pair.id },
    get: name => name.toLowerCase() === 'x-openstock-order-token' ? 'test-order-token' : undefined,
  }, applied);
  assert.equal(applied.statusCode, 200);
  assert.equal(applied.body.result.execution_analysis.applied.value, 0.25);
  assert.equal(applied.headers['Cache-Control'], 'no-store');

  const demoHandlers = routeHandlers(root, { demoMode: true }, env);
  const demo = response();
  await demoHandlers['POST /api/algo-trader/smart-research/apply-proposal']({
    body: { pair_check_id: pair.id }, get: () => 'test-order-token',
  }, demo);
  assert.equal(demo.statusCode, 409);
});

test('Smart chart candidate API persists research-only annotations without placing orders', async t => {
  const root = await fixture(t);
  const handlers = routeHandlers(root, { demoMode: true });
  const created = response();
  await handlers['POST /api/algo-trader/smart-research/candidates']({ body: {
    symbol: 'SPCX', kind: 'entry', chart_range: '1D', timestamp: '2026-11-10T14:30:00Z', price: 100,
  } }, created);
  assert.equal(created.statusCode, 201);
  assert.equal(created.body.candidate.research_only, true);
  assert.equal(created.body.candidate.evaluation.status, 'not_matched');

  const listed = response();
  await handlers['GET /api/algo-trader/smart-research/candidates']({}, listed);
  assert.equal(listed.body.candidates.length, 1);
  assert.equal(listed.body.candidates[0].id, created.body.candidate.id);

  const deleted = response();
  await handlers['DELETE /api/algo-trader/smart-research/candidates/:id']({ params: { id: created.body.candidate.id } }, deleted);
  assert.equal(deleted.body.deleted, true);
  assert.deepEqual(deleted.body.deleted_ids, [created.body.candidate.id]);
  const empty = response();
  await handlers['GET /api/algo-trader/smart-research/candidates']({}, empty);
  assert.deepEqual(empty.body.candidates, []);
});

test('Smart research pair check stores its result without creating candidate history', async t => {
  const root = await fixture(t);
  const handlers = routeHandlers(root, { demoMode: true });
  const checked = response();
  await handlers['POST /api/algo-trader/smart-research/check-pair']({ body: {
    entry: { symbol: 'SPCX', chart_range: '1D', timestamp: '2026-11-10T14:30:00Z', price: 100 },
    exit: { symbol: 'SPCX', chart_range: '1D', timestamp: '2026-11-11T14:30:00Z', price: 105 },
  } }, checked);

  assert.equal(checked.statusCode, 200);
  assert.equal(checked.headers['Cache-Control'], 'no-store');
  assert.equal(checked.body.result.research_only, true);
  assert.equal(checked.body.result.entry.evaluation.status, 'not_matched');
  assert.ok(['matched', 'not_matched'].includes(checked.body.result.exit.evaluation.status));
  const history = response();
  await handlers['GET /api/algo-trader/smart-research/candidates']({}, history);
  assert.deepEqual(history.body.candidates, []);
  const researchDatabase = new Database(path.join(root, 'data', 'demo', 'algo_market.sqlite3'), { readonly: true });
  try {
    const stored = researchDatabase.prepare('SELECT symbol, buy_status, sell_status FROM smart_research_pair_check WHERE id = ?').get(checked.body.result.id);
    assert.deepEqual(stored, {
      symbol: 'SPCX', buy_status: 'not_matched', sell_status: checked.body.result.exit.evaluation.status,
    });
  } finally {
    researchDatabase.close();
  }
});

function response() {
  return {
    statusCode: 200,
    headers: {},
    set(name, value) { this.headers[name] = value; return this; },
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
  };
}

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'openstock-algo-test-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.mkdir(path.join(root, 'options'), { recursive: true });
  await fs.writeFile(path.join(root, 'options', 'config.default.json'), JSON.stringify(optionsDefaults));
  // Shared Algo settings defaults and rules come from the algo-trader repo; the editor refuses to run without them.
  await fs.mkdir(path.join(root, 'portfolio'), { recursive: true });
  for (const name of ['algo-strategy-rules.json', 'algo-strategy-config.default.json']) {
    await fs.copyFile(
      path.join(require('../lib/paths').algoTraderRoot(), 'portfolio', name),
      path.join(root, 'portfolio', name),
    );
  }
  return root;
}


async function writeSnapshotRows(root, rows) {
  const db = new Database(path.join(root, 'data', 'algo_state.sqlite3'));
  try {
    db.exec([
      "CREATE TABLE account_snapshots (",
      "id INTEGER PRIMARY KEY AUTOINCREMENT, trading_mode TEXT NOT NULL, account_id TEXT NOT NULL,",
      "snapshot_kind TEXT NOT NULL CHECK (snapshot_kind IN ('intraday', 'close')), market_day TEXT NOT NULL,",
      "taken_at TEXT NOT NULL, equity REAL NOT NULL, payload_json TEXT NOT NULL,",
      "UNIQUE (trading_mode, account_id, snapshot_kind, taken_at))"
    ].join(' '));
    const insert = db.prepare([
      "INSERT INTO account_snapshots (trading_mode, account_id, snapshot_kind, market_day, taken_at, equity, payload_json)",
      "VALUES (?, ?, ?, ?, ?, ?, ?)"
    ].join(' '));
    for (const row of rows) {
      insert.run('algo', row.account_id, row.snapshot_kind, row.date, row.timestamp, row.equity, JSON.stringify(row));
    }
  } finally { db.close(); }
}

async function writeCoordinatorState(root, marketState, portfolio) {
  const dataDir = path.join(root, 'data');
  await fs.mkdir(dataDir, { recursive: true });
  const db = new Database(path.join(dataDir, 'algo_state.sqlite3'));
  try {
    db.exec(`CREATE TABLE coordinator (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      market_state TEXT NOT NULL,
      state_json TEXT NOT NULL,
      revision INTEGER NOT NULL CHECK (revision >= 1),
      updated_at TEXT NOT NULL
    )`);
    db.prepare(`INSERT INTO coordinator (id, market_state, state_json, revision, updated_at)
      VALUES (1, ?, ?, 1, ?)`)
      .run(marketState, JSON.stringify(portfolio), '2026-10-20T20:00:00Z');
  } finally {
    db.close();
  }
}

test('Smart stock history accepts configured Smart symbols outside the regular universe', async t => {
  const root = await fixture(t);
  await writeCoordinatorState(root, 'REGULAR', { account_id: 'test-account', universe: { tickers: [] } });
  const previousKey = process.env.ALPACA_EQUITY_API_KEY;
  const previousSecret = process.env.ALPACA_EQUITY_API_SECRET;
  delete process.env.ALPACA_EQUITY_API_KEY;
  delete process.env.ALPACA_EQUITY_API_SECRET;
  t.after(() => {
    if (previousKey === undefined) delete process.env.ALPACA_EQUITY_API_KEY;
    else process.env.ALPACA_EQUITY_API_KEY = previousKey;
    if (previousSecret === undefined) delete process.env.ALPACA_EQUITY_API_SECRET;
    else process.env.ALPACA_EQUITY_API_SECRET = previousSecret;
  });
  const handlers = routeHandlers(root);

  for (const symbol of ['SPCX', 'ANT']) {
    const res = response();
    await handlers['GET /api/algo-trader/universe/:symbol/history']({ params: { symbol }, query: { range: '1mo' } }, res);
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.body.points, []);
    assert.equal(res.headers['Cache-Control'], 'no-store');
  }
  const unknown = response();
  await handlers['GET /api/algo-trader/universe/:symbol/history']({ params: { symbol: 'UNKNOWN' }, query: { range: '1mo' } }, unknown);
  assert.equal(unknown.statusCode, 404);
});

test('the retired options account key returns the Smart payload', async t => {
  const root = await fixture(t);
  await writeSmartSettings(root, 0.75);
  await writeCoordinatorState(root, 'REGULAR', {
    last_scan_at: '2026-10-20T20:00:00Z',
    last_scan_status: 'ok',
    entries_paused: false,
    market_regime: { regime: 'range_bound', volatility_state: 'normal', regime_engine: 'committee' },
  });
  const previous = process.env.ALPACA_SMART_ACCOUNT_ID;
  delete process.env.ALPACA_SMART_ACCOUNT_ID;
  t.after(() => {
    if (previous === undefined) delete process.env.ALPACA_SMART_ACCOUNT_ID;
    else process.env.ALPACA_SMART_ACCOUNT_ID = previous;
  });

  const handlers = routeHandlers(root);
  for (const account of ['options', 'smart']) {
    const res = response();
    await handlers['GET /api/algo-trader']({ query: { account } }, res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.account_type, 'smart');
    assert.equal(res.body.account.mode, 'paper');
    assert.equal(res.body.settings.add_drop_from_last_buy_pct, 0.75);
    assert.deepEqual(res.body.account.active_strategies, ['smart']);
    assert.equal(Object.hasOwn(res.body.account, 'account_id'), false);
  }
  const compactSmart = response();
  await handlers['GET /api/algo-trader']({ query: { account: 'smart', include_history: '0' } }, compactSmart);
  assert.equal(compactSmart.statusCode, 200);
  assert.equal(compactSmart.body.account_type, 'smart');
  assert.deepEqual(compactSmart.body.performance.history, []);
  const unknown = response();
  await handlers['GET /api/algo-trader']({ query: { account: 'bogus' } }, unknown);
  assert.equal(unknown.statusCode, 400);
});

test('equity summary omits history on request and the history endpoint preserves it separately', async t => {
  const root = await fixture(t);
  await writeCoordinatorState(root, 'REGULAR', { account_id: 'test-account', universe: { tickers: [] } });
  await writeSnapshotRows(root, [
    { account_id: 'test-account', date: '2026-11-27', timestamp: '2026-11-27T15:00:00.000Z', snapshot_kind: 'intraday', equity: 100, cash: 40, invested: 60, position_count: 1, daily_pnl: 2, daily_pnl_pct: 2 },
    { account_id: 'test-account', date: '2026-11-28', timestamp: '2026-11-28T15:00:00.000Z', snapshot_kind: 'intraday', equity: 105, cash: 30, invested: 75, position_count: 1, daily_pnl: 5, daily_pnl_pct: 5 },
  ]);
  const handlers = routeHandlers(root);
  const compact = response();
  await handlers['GET /api/algo-trader']({ query: { account: 'equity', include_history: '0' } }, compact);
  assert.equal(compact.statusCode, 200);
  assert.deepEqual(compact.body.performance.history, []);
  assert.equal(compact.body.performance.latest_snapshot.equity, 105);
  assert.equal(compact.body.performance.metrics.equity, 105);
  const history = response();
  await handlers['GET /api/algo-trader/performance-history']({ query: { account: 'equity' } }, history);
  assert.equal(history.statusCode, 200);
  assert.deepEqual(history.body.history.map(point => point.equity), [100, 105]);
  const backwardsCompatible = response();
  await handlers['GET /api/algo-trader']({ query: { account: 'equity' } }, backwardsCompatible);
  assert.equal(backwardsCompatible.body.performance.history.length, 2);
  const invalid = response();
  await handlers['GET /api/algo-trader/performance-history']({ query: { account: 'bogus' } }, invalid);
  assert.equal(invalid.statusCode, 400);
});

test('Equity and Smart account history load from Alpaca before local strategy snapshots exist', async t => {
  const root = await fixture(t);
  const equityId = 'equity-history-account';
  const smartId = 'smart-history-account';
  await writeCoordinatorState(root, 'REGULAR', {
    account_id: equityId, universe: { tickers: [] }, entries_paused: true, entry_pause_reasons: [],
  });
  const env = {
    ALPACA_EQUITY_API_KEY: 'equity-history-key',
    ALPACA_EQUITY_API_SECRET: 'equity-history-secret',
    ALPACA_EQUITY_ACCOUNT_ID: equityId,
    ALPACA_SMART_API_KEY: 'smart-history-key',
    ALPACA_SMART_API_SECRET: 'smart-history-secret',
    ALPACA_SMART_ACCOUNT_ID: smartId,
  };
  const dates = ['2026-11-27T21:00:00Z', '2026-11-30T21:00:00Z'];
  const fetchImpl = async (_url, options) => ({
    ok: true,
    json: async () => ({
      timestamp: dates.map(value => Date.parse(value) / 1000),
      equity: options.headers['APCA-API-KEY-ID'] === env.ALPACA_SMART_API_KEY ? [200, 202] : [100, 101],
    }),
  });
  const handlers = routeHandlers(root, {}, env, fetchImpl);

  for (const [account, latestEquity] of [['equity', 101], ['smart', 202]]) {
    const summary = response();
    await handlers['GET /api/algo-trader']({ query: { account } }, summary);
    assert.equal(summary.statusCode, 200);
    assert.equal(summary.body.performance.latest_snapshot.equity, latestEquity);
    assert.equal(summary.body.performance.metrics.equity, latestEquity);

    const history = response();
    await handlers['GET /api/algo-trader/performance-history']({ query: { account } }, history);
    assert.equal(history.statusCode, 200);
    assert.deepEqual(history.body.history.map(point => point.equity), [latestEquity - (account === 'smart' ? 2 : 1), latestEquity]);
  }
});
test('equity research payload includes the latest optimizer cycle and strategy discovery results', async t => {
  const root = await fixture(t);
  const dataDir = path.join(root, 'data');
  const researchDir = path.join(dataDir, 'research', 'simulation', 'optimizer');
  await fs.mkdir(researchDir, { recursive: true });
  await writeCoordinatorState(root, 'REGULAR', {
    account_id: 'test-account', universe: { tickers: [] },
  });
  await fs.writeFile(path.join(researchDir, 'latest.json'), JSON.stringify({
    invocation_id: 'run123', status: 'completed', run_date_et: '2026-10-21',
    created_at: '2026-10-21T15:09:36.925Z',
    data: { strategy_research_range: { start: '2024-01-01', end: '2026-10-19' } },
    stage_timings: { total_seconds: 1574.2 },
    adaptive_research: { discovery: { strategies: {
      mean_reversion: {
        status: 'completed', archive_sequence: 28, search_iterations: 5,
        adaptive_novelty: { new_parameter_variants_on_this_data: 12 },
        selection_status: 'eligible_positive_candidate',
        selected_candidate: { name: 'iteration_02:bayes_011', eligible: true, metrics: { net_return_pct: 0.0153, closed_trade_count: 4 } },
        window_search: { attempts: [
          { window_days: 10, selected_candidate: 'candidate_a', selected_fitness: -0.1, fitness_delta: 0.05 },
          { window_days: 20, selected_candidate: 'iteration_02:bayes_011', selected_fitness: 0.5244, fitness_delta: 0.6744 },
        ] },
      },
    } } },
  }));

  const handlers = routeHandlers(root);
  const res = response();
  await handlers['GET /api/algo-trader']({ query: { account: 'equity' } }, res);

  assert.equal(res.statusCode, 200);
  const optimizer = res.body.research.optimizer.latest;
  assert.equal(optimizer.run_id, 'optimization-run123');
  assert.equal(optimizer.range_start, '2024-01-01');
  assert.equal(optimizer.new_variants, 12);
  assert.equal(optimizer.archive_sequence, 28);
  assert.equal(optimizer.strategies[0].selected_candidate, 'iteration_02:bayes_011');
  assert.equal(optimizer.strategies[0].top_tested_fitness, 0.5244);
  assert.equal(optimizer.strategies[0].top_tested_delta, 0.6744);
});

test('equity payload reports entries paused while the market is closed, even if the last scan did not pause', async t => {
  const root = await fixture(t);
  await writeCoordinatorState(root, 'CLOSED', {
    account_id: 'test-account', universe: { tickers: [] },
    last_scan_at: '2026-10-30T19:59:47-04:00', last_scan_status: 'ok',
    entries_paused: false, entry_pause_reasons: [],
  });

  const handlers = routeHandlers(root, {}, {
    ALPACA_EQUITY_API_KEY: 'paper-key',
    ALPACA_EQUITY_API_SECRET: 'paper-secret',
    ALPACA_EQUITY_ACCOUNT_ID: 'paper-account',
  });
  const res = response();
  await handlers['GET /api/algo-trader']({ query: { account: 'equity' } }, res);

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.account.entries_paused, true);
  assert.deepEqual(res.body.account.entry_pause_reasons, ['Equity market is closed']);
});

test('equity payload explains which paper account credentials are missing', async t => {
  const root = await fixture(t);
  await writeCoordinatorState(root, 'UNKNOWN', {
    account_id: null, universe: { tickers: [] }, entries_paused: true, entry_pause_reasons: [],
  });

  const handlers = routeHandlers(root, {}, {});
  const res = response();
  await handlers['GET /api/algo-trader']({ query: { account: 'equity' } }, res);

  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.body.account.entry_pause_reasons, [
    'Add ALPACA_EQUITY_API_KEY, ALPACA_EQUITY_API_SECRET, ALPACA_EQUITY_ACCOUNT_ID to .env to connect the Equity paper account',
  ]);
});

test('fresh coordinator setup failures explain that npm start must finish', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'openstock-algo-not-ready-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const handlers = routeHandlers(root, {}, {});

  const universe = response();
  await handlers['GET /api/algo-trader/universe']({}, universe);
  assert.equal(universe.statusCode, 503);
  assert.match(universe.body.error, /state database is not ready/i);

  const account = response();
  await handlers['GET /api/algo-trader']({ query: { account: 'equity' } }, account);
  assert.equal(account.statusCode, 503);
  assert.match(account.body.error, /state database is not ready/i);
});

test('the dashboard has no settings write route; settings change only through the research lab', async t => {
  const root = await fixture(t);
  const handlers = routeHandlers(root);
  assert.equal(handlers['PUT /api/algo-trader/config'], undefined);
});

test('equity strategy performance combines realized and open P/L and keeps unpriced activity partial', () => {
  const performance = registerAlgoTraderRoutes.equityStrategyPerformance({
    strategy_pnl: { momentum: '25.00' },
    strategy_basis: { momentum: '100.00' },
    strategy_open_pnl: { momentum: '5.00' },
    strategy_open_basis: { momentum: '50.00' },
    strategy_latest_activity: {
      momentum: { at: '2026-10-22T10:00:00Z', action: 'SELL', pnl_usd: 25, pnl_pct: 25, status: 'closed' },
      breakout: { at: '2026-10-22T11:00:00Z', action: 'BUY', pnl_usd: null, pnl_pct: null, status: 'open · mark unavailable' },
    },
    realized_pnl_complete: true,
    strategy_attribution_complete: true,
    strategy_open_pnl_complete: false,
  });

  assert.equal(performance.status, 'partial');
  assert.deepEqual(performance.strategies.map(row => row.strategy), ['momentum', 'breakout']);
  assert.equal(performance.strategies[0].cumulative_pnl_usd, 30);
  assert.equal(performance.strategies[0].cumulative_pnl_pct, 20);
  assert.equal(performance.strategies[1].cumulative_pnl_usd, null);
  assert.equal(performance.strategies[1].latest_activity.action, 'BUY');
});

test('options strategy performance reports closed and marked open trades with cumulative returns', () => {
  const entryLeg = {
    symbol: 'SPY261120C00600000', side: 'buy', position_intent: 'buy_to_open',
  };
  const exitLeg = {
    symbol: 'SPY261120C00600000', side: 'sell', position_intent: 'sell_to_close',
  };
  const entry = {
    client_order_id: 'entry', logged_at: '2026-10-20T10:00:00Z',
    signal: { strategy: 'vrp', underlying: 'SPY' },
    order: { legs: [entryLeg] },
    broker_response: { legs: [{ symbol: entryLeg.symbol, filled_qty: 1, filled_avg_price: 2 }] },
  };
  const openPerformance = registerAlgoTraderRoutes.optionsStrategyPerformance(
    [entry], [{ client_order_id: 'entry', logged_at: entry.logged_at, status: 'filled', filled_qty: 1 }], [],
    [{ logged_at: '2026-10-22T10:00:00Z', open_option_positions: [{ symbol: entryLeg.symbol, qty: 1, midpoint: 2.5, average_entry_price: 2 }] }],
  );
  assert.equal(openPerformance.strategies[0].latest_pnl_usd, 50);
  assert.equal(openPerformance.strategies[0].latest_pnl_pct, 25);
  assert.equal(openPerformance.strategies[0].cumulative_pnl_usd, 50);
  assert.equal(openPerformance.strategies[0].complete, true);

  const exit = {
    client_order_id: 'exit', logged_at: '2026-10-21T10:00:00Z',
    signal: { strategy: 'vrp', underlying: 'SPY' },
    order: { legs: [exitLeg] },
    broker_response: { legs: [{ symbol: exitLeg.symbol, filled_qty: 1, filled_avg_price: 3 }] },
  };
  const closedPerformance = registerAlgoTraderRoutes.optionsStrategyPerformance(
    [entry, exit], [
      { client_order_id: 'entry', logged_at: entry.logged_at, status: 'filled', filled_qty: 1 },
      { client_order_id: 'exit', logged_at: exit.logged_at, status: 'filled', filled_qty: 1 },
    ], [], [{ logged_at: '2026-10-22T10:00:00Z', open_option_positions: [] }],
  );
  assert.equal(closedPerformance.strategies[0].latest_activity.status, 'closed');
  assert.equal(closedPerformance.strategies[0].latest_pnl_usd, 100);
  assert.equal(closedPerformance.strategies[0].latest_pnl_pct, 50);
  assert.equal(closedPerformance.strategies[0].cumulative_pnl_usd, 100);
  assert.equal(closedPerformance.strategies[0].complete, true);
});

test('strategy euro amounts use the supplied current FX rate', () => {
  const result = registerAlgoTraderRoutes.attachEuroAmounts({ strategies: [
    { strategy: 'vrp', latest_pnl_usd: 10, cumulative_pnl_usd: 25 },
  ] }, { rate: 0.9, date: '2026-10-21', source: 'test' });
  assert.equal(result.strategies[0].latest_pnl_eur, 9);
  assert.equal(result.strategies[0].cumulative_pnl_eur, 22.5);
});
