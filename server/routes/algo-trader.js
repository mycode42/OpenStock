const path = require('node:path');
const { timingSafeEqual } = require('node:crypto');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { configFilePath } = require('../../lib/paths');
const { saveThetaDataKey } = require('../algo-trader/env-settings');
const { readCoordinatorState, readJson, safeObject } = require('../algo-trader/io');
const { attachEuroAmounts, equityStrategyPerformance, optionsStrategyPerformance } = require('../algo-trader/performance');
const { loadOptionsSettings, loadSettings } = require('../algo-trader/settings');
const { loadRules } = require('../algo-trader/settings-rules');
const { buildPayload, readSnapshotHistory } = require('../algo-trader/equity');
const { buildOptionsPayload } = require('../algo-trader/options');
const { UNIVERSE_HISTORY_RANGES, buildUniversePayload, fetchAlpacaUniverseHistory } = require('../algo-trader/universe');
const { buildSmartPayload, SMART_SETTINGS, SMART_REPLAY } = require('../algo-trader/smart');
const { LabError, ResearchLab } = require('../algo-trader/research-lab');
const { buildDataStatus } = require('../algo-trader/data-status');
const research = require('../algo-trader/research-control');
const { buildMomentumPayload } = require('../algo-trader/momentum-paper');
const { fetchAlpacaPortfolioHistory, mergePortfolioHistory } = require('../algo-trader/account-history');
const { listSmartCandidates, createSmartCandidate, checkSmartPair, deleteSmartCandidate } = require('../algo-trader/smart-candidates');
const { applySmartPairProposal } = require('../algo-trader/smart-pair-analysis');
const execFileAsync = promisify(execFile);

async function activateThetaPipeline() {
    if (process.platform === 'linux') {
        await execFileAsync('systemctl', ['--user', 'enable', '--now', 'theta-pipeline.timer'], { timeout: 15000 });
        await execFileAsync('systemctl', ['--user', 'start', '--no-block', 'theta-pipeline.service'], { timeout: 15000 });
        return true;
    }
    // The launchd scheduler reloads .env every few seconds and runs enabled
    // history jobs as soon as their required keys appear. Confirm setup loaded it.
    if (process.platform === 'darwin') {
        const uid = process.getuid?.();
        if (uid === undefined) return false;
        await execFileAsync('launchctl', ['print', `gui/${uid}/com.openstock.algo.scheduler`], { timeout: 15000 });
        return true;
    }
    return false;
}

function algoSetupError(error, context) {
    const message = String(error?.message || '');
    if (error?.code === 'SQLITE_CANTOPEN'
        || /Cannot open database|unable to open database file|Algo coordinator state is missing/i.test(message)) {
        return 'The Algo Trader state database is not ready. Leave npm start running until setup completes, then refresh.';
    }
    return `${context} is unavailable. Check the npm start setup output and Algo Trader logs, then retry.`;
}

function mergeOptionsIntoEquity(equityPayload, optionsPayload) {
    const equityPerformance = safeObject(equityPayload.strategy_performance);
    const optionsPerformance = safeObject(optionsPayload?.strategy_performance);
    const optionsStrategies = (Array.isArray(optionsPerformance.strategies) ? optionsPerformance.strategies : [])
        .map(strategy => ({ ...strategy, is_options: true, asset_class: 'options' }));
    const strategies = [
        ...(Array.isArray(equityPerformance.strategies) ? equityPerformance.strategies : []),
        ...optionsStrategies,
    ];
    const hasActivity = strategies.some(strategy => strategy.latest_activity
        || strategy.cumulative_pnl_eur !== null && strategy.cumulative_pnl_eur !== undefined);
    const completeStatuses = new Set(['ready', 'empty']);
    const status = completeStatuses.has(equityPerformance.status) && completeStatuses.has(optionsPerformance.status)
        ? hasActivity ? 'ready' : 'empty'
        : 'partial';
    const knownStrategies = [...new Set([
        ...(Array.isArray(equityPerformance.known_strategies) ? equityPerformance.known_strategies : []),
        ...(Array.isArray(optionsPerformance.known_strategies) ? optionsPerformance.known_strategies : []),
    ])];
    const optionsActivity = (Array.isArray(optionsPayload?.activity) ? optionsPayload.activity : []).map(item => {
        const title = String(item.title || 'activity')
            .replace(/^(?:Smart|Options)\s*(?:·\s*)?/i, '')
            .replace(/\bSmart\b/gi, 'Options');
        return { ...item, title: `Options · ${title}` };
    });
    const activityTime = value => {
        const timestamp = Date.parse(value || '');
        return Number.isFinite(timestamp) ? timestamp : 0;
    };
    const activity = [...(Array.isArray(equityPayload.activity) ? equityPayload.activity : []), ...optionsActivity]
        .filter(item => item.at)
        .sort((left, right) => activityTime(right.at) - activityTime(left.at))
        .slice(0, 24);
    const optionsActiveStrategies = (Array.isArray(optionsPayload?.account?.active_strategies) ? optionsPayload.account.active_strategies : [])
        .map(strategy => `Options · ${String(strategy).replace(/^Options\s*(?:·\s*)?/i, '')}`);
    const activeStrategies = [...new Set([
        ...(Array.isArray(equityPayload.account?.active_strategies) ? equityPayload.account.active_strategies : []),
        ...optionsActiveStrategies,
    ])];
    const optionsUnavailable = optionsPerformance.status === 'unavailable';
    return {
        ...equityPayload,
        account: {
            ...equityPayload.account,
            active_strategies: activeStrategies,
            active_strategies_label: 'Equity and options strategies',
        },
        strategy_performance: {
            ...equityPerformance,
            status,
            message: optionsUnavailable
                ? 'Equity activity is available; Options activity could not be reconciled.'
                : 'Equity and Options strategy fills and activity are shown together.',
            source: optionsUnavailable ? equityPerformance.source : 'Alpaca paper equity and options records',
            fx_rate: equityPerformance.fx_rate ?? optionsPerformance.fx_rate ?? null,
            fx_date: equityPerformance.fx_date || optionsPerformance.fx_date || null,
            fx_source: equityPerformance.fx_source || optionsPerformance.fx_source || null,
            known_strategies: knownStrategies,
            strategies,
        },
        activity,
    };
}

async function readOptionsForEquity(root) {
    try {
        return await buildOptionsPayload(root);
    } catch (error) {
        console.error(`Options activity unavailable in Equity view: ${error.message}`);
        return { account: {}, activity: [], strategy_performance: { status: 'unavailable', strategies: [], known_strategies: [] } };
    }
}

module.exports = function registerAlgoTraderRoutes({ app, root = require('../../lib/paths').algoTraderRoot(), now = () => new Date(), env = process.env, fetchImpl = fetch }) {
    app.get('/api/algo-trader/universe/:symbol/history', async (req, res) => {
        const symbol = String(req.params?.symbol || '').trim().toUpperCase();
        const range = String(req.query?.range || '1d');
        if (!/^[A-Z0-9.-]{1,16}$/.test(symbol)) return res.status(400).json({ error: 'Invalid universe symbol' });
        if (!Object.hasOwn(UNIVERSE_HISTORY_RANGES, range)) return res.status(400).json({ error: 'Unsupported history range' });
        if (app.locals?.demoMode) {
            const history = app.locals.demoData.universeHistory(symbol, range, now());
            return history ? res.json(history) : res.status(404).json({ error: 'Symbol is not in the demo universe' });
        }
        try {
            const state = await readCoordinatorState(root);
            const universe = safeObject(safeObject(state.strategy_portfolio).universe);
            const symbols = Array.isArray(universe.tickers) ? universe.tickers.map(value => String(value || '').toUpperCase()) : [];
            if (!symbols.includes(symbol) && !SMART_SETTINGS.universe.includes(symbol)) return res.status(404).json({ error: 'Symbol is not in the current Algo Trader universe' });
            res.set('Cache-Control', 'no-store');
            res.json(await fetchAlpacaUniverseHistory(root, symbol, range));
        } catch (error) {
            console.error(`Algo Trader universe history unavailable: ${error.message}`);
            res.status(503).json({ error: 'Alpaca universe history is unavailable' });
        }
    });

    app.get('/api/algo-trader/smart-research/candidates', async (_req, res) => {
        try {
            res.set('Cache-Control', 'no-store');
            res.json({ candidates: await listSmartCandidates(root, { demoMode: app.locals?.demoMode === true }) });
        } catch (error) {
            console.error(`Smart research candidates unavailable: ${error.message}`);
            res.status(503).json({ error: 'Smart research candidates are unavailable' });
        }
    });

    app.post('/api/algo-trader/smart-research/check-pair', async (req, res) => {
        try {
            const result = await checkSmartPair(root, safeObject(req.body), { demoMode: app.locals?.demoMode === true });
            res.set('Cache-Control', 'no-store');
            res.json({ result });
        } catch (error) {
            const status = Number.isInteger(error.statusCode) ? error.statusCode : 503;
            if (status !== 400) console.error(`Smart research pair could not be checked: ${error.message}`);
            res.status(status).json({ error: status === 400 ? error.message : 'Smart research pair could not be checked' });
        }
    });

    app.post('/api/algo-trader/smart-research/apply-proposal', async (req, res) => {
        res.set('Cache-Control', 'no-store');
        if (app.locals?.demoMode) return res.status(409).json({ error: 'Live Smart settings cannot be changed in demo mode.' });
        const configuredToken = String(env.OPENSTOCK_ORDER_TOKEN || '').trim();
        if (!configuredToken) return res.status(403).json({ error: 'The order token is not configured on the server.' });
        const suppliedHeader = typeof req.get === 'function'
            ? req.get('X-OpenStock-Order-Token')
            : req.headers?.['x-openstock-order-token'];
        const suppliedToken = Buffer.from(String(suppliedHeader || ''));
        const expectedToken = Buffer.from(configuredToken);
        if (suppliedToken.length !== expectedToken.length || !timingSafeEqual(suppliedToken, expectedToken)) {
            return res.status(401).json({ error: 'Invalid order token.' });
        }
        const pairCheckId = String(safeObject(req.body).pair_check_id || '').trim();
        if (!pairCheckId || pairCheckId.length > 100) return res.status(400).json({ error: 'A valid checked pair is required.' });
        try {
            const result = await applySmartPairProposal(root, pairCheckId);
            res.set('Cache-Control', 'no-store');
            res.json({ result });
        } catch (error) {
            const status = Number.isInteger(error.statusCode) ? error.statusCode : 503;
            if (status >= 500) console.error(`Smart research setting could not be applied: ${error.message}`);
            res.status(status).json({ error: status >= 500 ? 'The Smart setting could not be applied.' : error.message });
        }
    });

    app.post('/api/algo-trader/smart-research/candidates', async (req, res) => {
        try {
            const candidate = await createSmartCandidate(root, safeObject(req.body), { demoMode: app.locals?.demoMode === true });
            res.status(201).json({ candidate });
        } catch (error) {
            const status = Number.isInteger(error.statusCode) ? error.statusCode : 503;
            if (status !== 400) console.error(`Smart research candidate could not be saved: ${error.message}`);
            res.status(status).json({ error: status === 400 ? error.message : 'Smart research candidate could not be saved' });
        }
    });

    app.delete('/api/algo-trader/smart-research/candidates/:id', async (req, res) => {
        try {
            const deleted = await deleteSmartCandidate(root, String(req.params?.id || ''), { demoMode: app.locals?.demoMode === true });
            if (!deleted.length) return res.status(404).json({ error: 'Smart research candidate was not found' });
            res.json({ deleted: true, deleted_ids: deleted });
        } catch (error) {
            console.error(`Smart research candidate could not be deleted: ${error.message}`);
            res.status(503).json({ error: 'Smart research candidate could not be deleted' });
        }
    });

    app.get('/api/algo-trader/universe', async (_req, res) => {
        if (app.locals?.demoMode) return res.json(app.locals.demoData.universePayload(now()));
        try {
            res.set('Cache-Control', 'no-store');
            res.json(await buildUniversePayload(root));
        } catch (error) {
            console.error(`Algo Trader universe unavailable: ${error.message}`);
            res.status(503).json({ error: algoSetupError(error, 'Algo universe') });
        }
    });

    // Read-only view of the momentum paper book on its own account. Demo mode uses simulated account data.
    app.get('/api/algo-trader/momentum-paper', async (_req, res) => {
        if (app.locals?.demoMode) return res.json(app.locals.demoData.momentumPayload(now()));
        try {
            res.set('Cache-Control', 'no-store');
            res.json(await buildMomentumPayload({ root, env: process.env, now: now() }));
        } catch (error) {
            console.error(`Momentum paper view unavailable: ${error.message}`);
            res.status(503).json({ error: 'Momentum paper view is unavailable' });
        }
    });

    app.get('/api/algo-trader/performance-history', async (req, res) => {
        const requested = req.query?.account || 'equity';
        const account = requested === 'options' ? 'smart' : requested;
        if (!['equity', 'smart'].includes(account)) return res.status(400).json({ error: 'Unsupported Algo Trader account' });
        if (app.locals?.demoMode) {
            const payload = account === 'smart'
                ? app.locals.demoData.smartPayload(now())
                : app.locals.demoData.algoPayload(account, now());
            return res.json({ history: payload.performance?.history || [] });
        }
        try {
            let history;
            if (account === 'smart') {
                const payload = await buildSmartPayload(root, { env, fetchImpl });
                history = payload.performance?.history || [];
            } else {
                const state = await readCoordinatorState(root);
                const accountId = safeObject(state.strategy_portfolio).account_id;
                const configuredAccountId = String(env.ALPACA_EQUITY_ACCOUNT_ID || '').trim();
                const accountMatches = !accountId || !configuredAccountId || accountId === configuredAccountId;
                const [snapshots, providerHistory] = await Promise.all([
                    readSnapshotHistory(path.join(root, 'data'), accountId),
                    accountMatches ? fetchAlpacaPortfolioHistory('equity', env, { fetchImpl }) : [],
                ]);
                history = mergePortfolioHistory(providerHistory, snapshots);
            }
            res.json({ history });
        } catch (error) {
            console.error('Algo Trader performance history unavailable: ' + error.message);
            res.status(503).json({ error: 'Algo Trader performance history is unavailable' });
        }
    });

    app.get('/api/algo-trader', async (req, res) => {
        // "options" is the retired name of the Smart account; old links keep working and get the Smart payload.
        const requested = req.query?.account || 'equity';
        const account = requested === 'options' ? 'smart' : requested;
        if (!['equity', 'smart'].includes(account)) return res.status(400).json({ error: 'Unsupported Algo Trader account' });
        const includeHistory = req.query?.include_history !== '0';
        if (app.locals?.demoMode) {
            const payload = account === 'smart'
                ? app.locals.demoData.smartPayload(now())
                : app.locals.demoData.algoPayload(account, now());
            if (account === 'smart') {
                payload.account = { ...(payload.account || {}), active_strategies: [SMART_SETTINGS.strategy], active_strategies_label: 'SPCX + ANT pullback candidate', regime_engine: 'H20 pullback' };
                payload.settings = { ...SMART_SETTINGS, read_only: true };
                payload.settings_readonly_fields = Object.keys(SMART_SETTINGS);
                payload.strategy_research = SMART_REPLAY;
            } else if (account === 'equity') {
                const combined = mergeOptionsIntoEquity(payload, app.locals.demoData.algoPayload('options', now()));
                if (!includeHistory) {
                    const performance = safeObject(combined.performance);
                    combined.performance = { ...performance, history: [], latest_snapshot: performance.latest_snapshot || performance.history?.at(-1) || null };
                }
                return res.json(combined);
            }
            if (!includeHistory) {
                const performance = safeObject(payload.performance);
                payload.performance = { ...performance, history: [], latest_snapshot: performance.latest_snapshot || performance.history?.at(-1) || null };
            }
            return res.json(payload);
        }
        try {
            const payload = account === 'smart'
                ? await buildSmartPayload(root, { includeHistory, env, fetchImpl })
                : mergeOptionsIntoEquity(
                    await buildPayload(root, { includeHistory, env, fetchImpl }),
                    await readOptionsForEquity(root),
                );
            res.json(payload);
        }
        catch (error) {
            console.error(`Algo Trader dashboard unavailable: ${error.message}`);
            res.status(503).json({ error: algoSetupError(error, 'Algo Trader data') });
        }
    });

    // Research lab: one job at a time, profiles, and promotion with rollback.
    // Without systemd (macOS, Docker) there is no nightly timer to wait for, so the guard reads "not running".
    const lab = new ResearchLab({
        root,
        nightlyRunning: async () => {
            try {
                return (await research.researchState()).running;
            } catch (error) {
                if (error?.code === 'ENOENT') return false;
                throw error;
            }
        },
    });
    app.get('/api/algo-trader/research/archive', async (req, res) => {
        const account = String(req.query?.account || 'options');
        if (account !== 'options') return res.status(400).json({ error: 'Only the options research archive is served here' });
        if (app.locals?.demoMode) return res.json({ demo_mode: true, history: [] });
        try {
            const jobs = await lab.recentJobs('options', 50);
            const history = await Promise.all(jobs.map(async job => {
                let results = [];
                try { results = (await lab.jobResults(job.id)).results || []; }
                catch (error) { results = [{ status: 'error', error: error.message }]; }
                const errors = results.filter(item => item.status === 'error').length;
                const trades = results.reduce((sum, item) => sum + (Number(item.observed_oos_trades ?? item.exploratory?.trade_count) || 0), 0);
                const names = (job.strategies || []).map(name => String(name).replaceAll('_', ' '));
                const createdAt = Number.isFinite(Date.parse(job.created_at || ''))
                    ? new Date(job.created_at).toISOString()
                    : null;
                return {
                    date: job.id,
                    date_label: createdAt || job.id,
                    created_at: createdAt,
                    status: job.state,
                    result: `${names.join(', ') || 'Options research'} · ${results.length} underlying result(s)`,
                    active_trials: (job.strategies || []).length,
                    trades,
                    errors,
                    options_strategies: (job.strategies || []).map(name => ({ name, status: errors ? 'error' : job.state === 'finished' ? 'completed' : job.state })),
                    options_lab_results: results,
                };
            }));
            res.set('Cache-Control', 'no-store');
            res.json({ demo_mode: false, history });
        } catch (error) {
            console.error(`Options research archive unavailable: ${error.message}`);
            res.status(503).json({ error: 'Options research archive is unavailable' });
        }
    });
    const labRoute = (handler) => async (req, res) => {
        try {
            res.json(await handler(req, res));
        } catch (error) {
            if (error instanceof LabError) return res.status(error.status).json({ error: error.message });
            if (error.status >= 400 && error.status < 500) return res.status(error.status).json({ error: error.message });
            console.error(`Research lab request failed: ${error.message}`);
            res.status(503).json({ error: 'Research lab is unavailable' });
        }
    };
    const labWrite = (handler) => (req, res, next) => {
        if (app.locals?.demoMode) return res.status(409).json({ error: 'Research lab runs are disabled in demo mode.' });
        return labRoute(handler)(req, res, next);
    };
    app.get('/api/algo-trader/research/lab', labRoute(req => {
        const account = String(req.query?.account || 'options');
        if (app.locals?.demoMode) return app.locals.demoData.labOverview(account);
        return lab.overview(account);
    }));
    app.post('/api/algo-trader/research/jobs', labWrite(async (req, res) => {
        const job = await lab.startJob(req.body);
        res.status(202);
        return job;
    }));
    // Read-only status of the scheduled data jobs. Demo mode has no ThetaData or cron jobs to report.
    app.get('/api/algo-trader/research/data-status', async (_req, res) => {
        if (app.locals?.demoMode) return res.json(app.locals.demoData.dataStatusPayload(now()));
        try {
            res.set('Cache-Control', 'no-store');
            res.json(await buildDataStatus({ root, envPath: configFilePath(env), now: now(), env }));
        } catch (error) {
            console.error(`Algo data status unavailable: ${error.message}`);
            res.status(503).json({ error: 'Data status is unavailable' });
        }
    });

    app.post('/api/algo-trader/research/theta-key', async (req, res) => {
        if (app.locals?.demoMode) return res.status(409).json({ error: 'ThetaData setup is unavailable in demo mode.' });
        try {
            const key = String(req.body?.api_key || '').trim();
            await saveThetaDataKey(configFilePath(env), key);
            env.THETA_DATA_API_KEY = key;
            env.OPENSTOCK_ENABLE_THETA_TIMER = '1';
            let scheduled = false;
            try { scheduled = await activateThetaPipeline(); }
            catch (error) { console.warn(`ThetaData key saved; pipeline activation is pending: ${error.message}`); }
            res.set('Cache-Control', 'no-store');
            res.json({ saved: true, scheduled });
        } catch (error) {
            const status = Number.isInteger(error.statusCode) ? error.statusCode : 500;
            if (status >= 500) console.error(`ThetaData key could not be saved: ${error.message}`);
            res.status(status).json({ error: status === 400 ? error.message : 'ThetaData setup could not be saved.' });
        }
    });

    app.get('/api/algo-trader/research/jobs/:id', labRoute(req => lab.jobStatus(req.params.id)));
    app.get('/api/algo-trader/research/jobs/:id/log', labRoute(req => lab.readLogChunk(req.params.id, req.query.offset)));
    app.get('/api/algo-trader/research/jobs/:id/results', labRoute(req => lab.jobResults(req.params.id)));
    app.post('/api/algo-trader/research/jobs/:id/cancel', labWrite(req => lab.cancelJob(req.params.id)));
    // The plan: which profile each strategy runs with, kept between visits.
    app.get('/api/algo-trader/research/plan', labRoute(req => lab.getPlan(String(req.query?.account || 'equity'))));
    app.put('/api/algo-trader/research/plan', labWrite(req => lab.setPlan(safeObject(req.body).account, safeObject(req.body).profiles)));
    app.get('/api/algo-trader/research/plan/preview', labRoute(req => {
        // The demo has no live settings to compare with, so its preview is empty.
        if (app.locals?.demoMode) return { account: String(req.query?.account || 'equity'), strategies: [], not_applied: [], changes: 0 };
        return lab.planPreview(String(req.query?.account || 'equity'));
    }));
    app.post('/api/algo-trader/research/plan/apply', labWrite(req => lab.planApply(safeObject(req.body).account || 'equity')));
    app.post('/api/algo-trader/research/plan/rollback', labWrite(req => lab.planRollback(safeObject(req.body).account || 'equity', { force: safeObject(req.body).force === true })));
    app.post('/api/algo-trader/research/profiles', labWrite(async req => ({
        profiles: await lab.saveProfile({ ...safeObject(req.body), source_job: safeObject(req.body).source_job || null }),
    })));
    app.post('/api/algo-trader/research/promote', labWrite(async req => {
        const body = safeObject(req.body);
        if (body.account !== 'options') throw new LabError('only options profiles can be promoted yet', 409);
        if (body.confirm !== true) return { ...(await lab.promotePreview(body.strategy, body.profile)), confirm_required: true };
        return lab.promote(body.strategy, body.profile);
    }));
    app.post('/api/algo-trader/research/rollback', labWrite(req => lab.rollback(safeObject(req.body).strategy)));
    // Nightly research timers and the kill switch. Changing them is refused in demo mode, like lab runs.
    app.get('/api/algo-trader/research/control', async (_req, res) => {
        if (app.locals?.demoMode) return res.json(research.demoState());
        try {
            res.set('Cache-Control', 'no-store');
            res.json(await research.researchState());
        } catch (error) {
            res.status(503).json({ error: `Research control is unavailable: ${error.message}` });
        }
    });
    app.post('/api/algo-trader/research/control/kill', labWrite(() => research.killRunningResearch()));
};

module.exports.buildPayload = buildPayload;
module.exports.equityStrategyPerformance = equityStrategyPerformance;
module.exports.optionsStrategyPerformance = optionsStrategyPerformance;
module.exports.attachEuroAmounts = attachEuroAmounts;
