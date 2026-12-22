const path = require('node:path');
const fs = require('node:fs');
const paths = require('./lib/paths');
require('dotenv').config({ path: paths.configFilePath(), quiet: true });
const express = require('express');
const compression = require('compression');
const { createRateLimiter } = require('./server/rate-limit');
const OpenStockDB = require('./database/db');
const { initDatabase } = require('./database/init');
const demoData = require('./server/demo-data');
const APP_VERSION = require('./package.json').version;

const {
    toISODateTime,
    berlinTradingDayStart,
    berlinTradingDayEnd,
    evenlySample,
    serializeStock,
    serializeBrokerStock,
    serializeAlertLevel,
    serializeTrade,
} = require('./server/serializers');
const { alertLevelInput, booleanField, toDatabaseDate, numberField, normaliseTrade } = require('./server/input');
const { dashboardData, captureEquitySnapshot, brokerError } = require('./server/services');
const { detectDemoSetup } = require('./server/demo-setup');
const { AlpacaClient } = require('./lib/brokers/alpaca');
const { createAlpacaQuoteFeed } = require('./server/alpaca-quote-feed');
const { createDemoBroker } = require('./server/demo-broker');
const { rawDatabase } = require('./server/alpaca-profile');
const { SNAPSHOT_MINUTES, captureAlpacaEquitySnapshot } = require('./lib/alpaca-equity-snapshots');
const { syncOpenOrders } = require('./lib/alpaca-orders');
const { monitorPaths, createMonitorLogger, runMonitorCycle, startMonitorLoop } = require('./lib/monitor-cycle');

const INDEX_HTML = fs.readFileSync(path.join(__dirname, 'www', 'index.html'), 'utf8');

function createApp({
    db: suppliedDb,
    dbPath = paths.databasePath(),
    fetchImpl = globalThis.fetch,
    now = () => new Date(),
    demoMode = null,
    algoTraderRoot = paths.algoTraderRoot(),
} = {}) {
    const db = suppliedDb || new OpenStockDB(dbPath);
    const app = express();
    app.disable('x-powered-by');
    // Behind a reverse proxy, the proxy sets X-Forwarded-Proto and X-Forwarded-Host. Those headers are
    // honoured only when OPENSTOCK_TRUST_PROXY=1 says a proxy is in front. Otherwise any client can set them.
    const trustProxy = process.env.OPENSTOCK_TRUST_PROXY === '1';
    app.set('trust proxy', trustProxy ? 1 : false);
    app.locals.db = db;
    app.locals.fetchImpl = fetchImpl;
    app.locals.alpacaClient = new AlpacaClient({ fetchImpl, timeoutMs: Number(process.env.ALPACA_TIMEOUT_MS || 10000) });
    const detectedDemoSetup = detectDemoSetup({ algoTraderRoot });
    app.locals.demoMode = demoMode === null ? detectedDemoSetup.demo_mode : Boolean(demoMode);
    app.locals.runtimeServices = {
        web: 'starting',
        monitor: app.locals.demoMode ? 'not_started' : 'waiting_for_credentials',
        snapshots: app.locals.demoMode ? 'not_started' : 'waiting_for_credentials',
        demoOrderSync: app.locals.demoMode ? 'active' : 'not_started',
    };
    // A configured endpoint is not proof that Alpaca accepted the keys, so the UI
    // explicitly says when the broker connection has not been checked.
    app.locals.getStartupStatus = () => {
        const configured = app.locals.demoMode
            ? false
            : typeof app.locals.alpacaClient.isConfigured === 'function'
                ? app.locals.alpacaClient.isConfigured()
                : detectedDemoSetup.alpaca_configured;
        const accountMode = configured ? detectedDemoSetup.account_mode : null;
        return {
            demo_mode: app.locals.demoMode,
            setup_required: !app.locals.demoMode && !configured,
            alpaca_configured: configured,
            mode: app.locals.demoMode ? 'demo' : configured ? accountMode : 'setup_required',
            account_mode: accountMode,
            connection: configured ? 'not_checked' : 'not_configured',
            setup: !app.locals.demoMode && !configured ? ['Add Alpaca API credentials to .env, then restart OpenStock'] : [],
            services: [
                { name: 'OpenStock dashboard and API', state: app.locals.runtimeServices.web },
                { name: 'Alpaca price and alert monitor', state: app.locals.runtimeServices.monitor, interval_seconds: 30 },
                { name: 'Equity account snapshots', state: app.locals.runtimeServices.snapshots, interval_minutes: SNAPSHOT_MINUTES },
                { name: 'Demo order simulator', state: app.locals.runtimeServices.demoOrderSync, interval_seconds: 5 },
            ],
        };
    };
    app.locals.demoStatus = app.locals.getStartupStatus();
    app.locals.demoData = demoData;
    // Demo mode runs the real Alpaca code paths against a simulated paper account. It never opens a broker connection.
    if (app.locals.demoMode) {
        // Orders the demo database already tracks are rebuilt in the broker, so a restart keeps positions and open orders.
        const storedOrders = rawDatabase(db).prepare(`SELECT broker_order_id, client_order_id, symbol, side, qty, limit_price_usd, status,
            filled_avg_price_usd, submitted_at, updated_at FROM alpaca_orders WHERE broker_order_id IS NOT NULL`).all();
        app.locals.alpacaClient = createDemoBroker({ now, ordersEnabled: process.env.OPENSTOCK_DEMO_DATABASE === '1', storedOrders });
        // The monitor normally moves orders on from cancel and fill. The demo has no monitor, so its orders are synced here.
        const timer = setInterval(() => syncOpenOrders({ db, client: app.locals.alpacaClient, now }).catch(() => {}), 5000);
        timer.unref();
        app.locals.demoOrderSyncTimer = timer;
    }
    const serializeConfiguredStock = (stock) => serializeBrokerStock(stock, db);
    // Security headers on every response. No Content-Security-Policy yet: the pages use inline scripts and styles.
    app.use((req, res, next) => {
        res.set({
            'X-Content-Type-Options': 'nosniff',
            'X-Frame-Options': 'DENY',
            'Referrer-Policy': 'no-referrer',
            'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
            'Cross-Origin-Opener-Policy': 'same-origin',
        });
        next();
    });
    // The public demo limits API calls per client address, so it cannot be flooded. Writes are limited harder.
    if (app.locals.demoMode) {
        // Clients are counted by the forwarded address. A forwarded header can be forged by a client on this machine,
        // so every request is also counted by its socket address, which no header can change.
        // Behind the Cloudflare tunnel every visitor reaches this server from loopback, so visitors are told apart by
        // CF-Connecting-IP, which Cloudflare sets. The header is trusted only when OPENSTOCK_TRUST_PROXY=1 and the
        // socket is loopback (cloudflared or a local reverse proxy). Direct connections are counted by socket address
        // even if they forge the header.
        const socketAddress = req => req.socket?.remoteAddress || 'unknown';
        const isTrustedProxySocket = (address) => {
            const value = String(address || '');
            return value === '127.0.0.1' || value === '::1' || value === '::ffff:127.0.0.1';
        };
        const visitorOf = req => {
            const socket = socketAddress(req);
            if (trustProxy && isTrustedProxySocket(socket)) return req.get('cf-connecting-ip') || req.ip || socket;
            return socket;
        };
        const apiLimit = createRateLimiter({ windowMs: 60_000, max: 240, keyOf: visitorOf });
        const writeLimit = createRateLimiter({ windowMs: 60_000, max: 20, keyOf: visitorOf });
        const directLimit = createRateLimiter({ windowMs: 60_000, max: 1200, keyOf: socketAddress });
        app.use('/api', (req, res, next) => {
            const fromTrustedProxy = trustProxy && isTrustedProxySocket(socketAddress(req)) && Boolean(req.get('cf-connecting-ip'));
            const direct = (cb) => (fromTrustedProxy ? cb() : directLimit(req, res, cb));
            return direct(() => {
                if (['GET', 'HEAD'].includes(req.method)) return apiLimit(req, res, next);
                return apiLimit(req, res, () => writeLimit(req, res, next));
            });
        });
    }
    app.use(express.json());
    app.use(express.urlencoded({ extended: false }));
    app.use('/api', (req, res, next) => {
        res.set({
            'Cache-Control': 'no-store, no-cache, must-revalidate, proxy-revalidate',
            Pragma: 'no-cache',
            Expires: '0',
            'X-OpenStock-Version': APP_VERSION,
        });
        const forwardedHost = trustProxy ? req.get('x-forwarded-host')?.split(',')[0].trim() : undefined;
        const requestHost = forwardedHost || req.get('host');
        // Every write must come from this site. A missing Origin header is refused, not waved through.
        if (
            ['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method) &&
            req.get('origin') !== `${req.protocol}://${requestHost}`
        ) {
            return res.status(403).json({ error: 'Same-origin mutation required' });
        }
        next();
    });
    // The hosted demo is shared. Visitors who are not on the local simulator must not persist edits
    // into the shared database. Local `npm run demo` stays writable on loopback without a Cloudflare visitor header.
    if (app.locals.demoMode) {
        const publicDemoForced = String(process.env.OPENSTOCK_PUBLIC_DEMO || '').trim() === '1';
        const isLoopbackSocket = (address) => {
            const value = String(address || '');
            return value === '127.0.0.1' || value === '::1' || value === '::ffff:127.0.0.1';
        };
        app.use('/api', (req, res, next) => {
            if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)) return next();
            if (req.path === '/refresh-prices') return next();
            const socket = req.socket?.remoteAddress || '';
            const publicVisitor = publicDemoForced || !isLoopbackSocket(socket) || Boolean(req.get('cf-connecting-ip'));
            if (!publicVisitor) return next();
            return res.status(409).json({
                error: 'The public demo is read-only. Run npm run demo locally to try alerts, simulated orders, and journal edits.',
            });
        });
    }
    // Compress only Algo Trader responses; preserve the existing API cache policy.
    app.use('/api/algo-trader', compression());
    app.get('/ads.txt', (req, res) => {
        if (!app.locals.demoMode) return res.sendStatus(404);
        res.type('text/plain').sendFile(path.join(__dirname, 'ads.txt'));
    });
    // The SPA shell is served below. In demo mode the dashboard loads AdSense directly.
    app.use(express.static(path.join(__dirname, 'www'), { index: false }));
    app.locals.alpacaQuoteFeed = createAlpacaQuoteFeed({ app, now });

    require('./server/routes/stocks')({
        app,
        serializeConfiguredStock,
        serializeAlertLevel,
        alertLevelInput,
        numberField,
        booleanField,
        now,
        berlinTradingDayStart,
        berlinTradingDayEnd,
        evenlySample,
        toISODateTime,
    });

    require('./server/routes/journal')({
        app,
        serializeTrade,
        normaliseTrade,
        numberField,
        toDatabaseDate,
        captureEquitySnapshot,
        toISODateTime,
    });

    require('./server/routes/alpaca')({ app });

    // Manual-account equity snapshots every five minutes, like the Algo and options accounts. Tests take no timers.
    if (process.env.NODE_ENV !== 'test' && !app.locals.demoMode && app.locals.alpacaClient.isConfigured()) {
        const snapshot = () => captureAlpacaEquitySnapshot({ db, client: app.locals.alpacaClient, now })
            .catch(error => console.warn(`Equity snapshot skipped: ${error.message}`));
        snapshot();
        app.locals.snapshotTimer = setInterval(snapshot, SNAPSHOT_MINUTES * 60_000);
        app.locals.snapshotTimer.unref();
        app.locals.runtimeServices.snapshots = 'active';
    }

    require('./server/routes/dashboard')({
        app,
        alpacaQuoteFeed: app.locals.alpacaQuoteFeed,
        now,
    });

    require('./server/routes/algo-trader')({ app, root: algoTraderRoot, now });
    require('./server/routes/system')({ app, root: algoTraderRoot });

    // Health check
    app.get('/health', (req, res) => {
        res.set({
            'Cache-Control': 'no-store, no-cache, must-revalidate, proxy-revalidate',
            Pragma: 'no-cache',
            Expires: '0',
            'X-OpenStock-Version': APP_VERSION,
        });
        res.json({ status: 'ok', version: APP_VERSION, timestamp: new Date().toISOString() });
    });

    // Serve index.html for all other routes (SPA fallback)
    app.get('/', (req, res) => {
        const html = INDEX_HTML
            .replace('<html lang="en">', app.locals.demoMode ? '<html lang="en" data-demo="1">' : '<html lang="en">')
            .replace('<!-- demo-adsense -->', '');
        res.type('html').send(html);
    });

    return app;
}

if (require.main === module) {
    const dbPath = paths.databasePath();
    const port = process.env.PORT || 3000;
    initDatabase({ dbPath });
    const app = createApp({ dbPath });
    const server = app.listen(port, '127.0.0.1', () => {
        app.locals.runtimeServices.web = 'active';
        console.log(`OpenStock server listening on 127.0.0.1:${port}`);
        if (app.locals.demoMode) {
            const { configuredWatchlist } = require('./server/alpaca-profile');
            const symbols = configuredWatchlist(app.locals.db).map(stock => stock.symbol);
            require('./server/demo-market-data').start({ symbols });
        }
    });
    // The price monitor runs in this process every 30 seconds, so alerts start and stop with the dashboard.
    // Demo mode has no Alpaca account to monitor, so it runs no cycles.
    let monitorLoop = null;
    if (!app.locals.demoMode && app.locals.alpacaClient.isConfigured()) {
        const logger = createMonitorLogger(monitorPaths());
        monitorLoop = startMonitorLoop({
            logger,
            runCycle: () => runMonitorCycle({
                db: app.locals.db.db,
                makeClient: ({ timeoutMs }) => new AlpacaClient({ timeoutMs }),
                logger,
            }),
        });
        app.locals.runtimeServices.monitor = 'active';
    }
    const shutdown = () => {
        console.log('OpenStock shutting down...');
        monitorLoop?.stop();
        server.close(() => {
            app.locals.db.db.close();
            process.exit(0);
        });
    };
    process.on('SIGTERM', shutdown);
    process.on('SIGINT', shutdown);
}

module.exports = {
    createApp,
    serializeStock,
    serializeTrade,
    berlinTradingDayStart,
    berlinTradingDayEnd,
    detectDemoSetup,
};
