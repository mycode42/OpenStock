const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const root = path.resolve(__dirname, '..');

test('chart artwork and axis labels are not text-selectable, while controls stay outside the rule', () => {
    const styles = fs.readFileSync(path.join(root, 'www/styles.css'), 'utf8');
    const start = styles.indexOf('/* Prevent selecting chart artwork and axis labels without affecting controls or readouts. */');
    const end = styles.indexOf('.chart-hit-area{', start);
    assert.ok(start >= 0 && end > start, 'shared chart selection rule exists');
    const rule = styles.slice(start, end);
    for (const selector of [
        '.interactive-line-chart', '.history-prices', '.history-dates',
        '.journal-equity-chart', '.algo-kpi-spark', '.journal-kpi-sparkline', '.journal-kpi-ring'
    ]) assert.ok(rule.includes(selector), selector + ' is covered');
    assert.match(rule, /-webkit-user-select:\s*none/);
    assert.match(rule, /user-select:\s*none/);
    assert.match(rule, /-webkit-touch-callout:\s*none/);
    assert.doesNotMatch(rule, /\.history-range|\.history-meta|\.history-change/);
});

test('responsive charts stretch their SVG interaction plane to the full visible width', () => {
    const source = fs.readFileSync(path.join(root, 'www/modules/charts.js'), 'utf8');
    assert.match(source, /viewBox="0 0 \$\{width\} \$\{height\}" preserveAspectRatio="none"/);
});

test('dashboard history charts are native EUR, smoothed, and use a fixed 1-day session scale', () => {
    const source = fs.readFileSync(path.join(root, 'www/modules/charts.js'), 'utf8');
    const formatting = fs.readFileSync(path.join(root, 'www/modules/formatting.js'), 'utf8');
    assert.match(source, /_chartPrice: Number\(point\[priceField\]\)/);
    assert.match(source, /primary: \['1y', '5y'\]\.includes\(range\) \? formatChartDate\(point\._chartTime\) : formatChartHoverTime\(point\._chartTime\)/);
    assert.match(source, /price: chartPrice\(point\._chartPrice, currency\)/);
    assert.match(source, /data-chart-readout/);
    assert.match(source, /data-chart-value/);
    assert.match(source, /updateValue\(point\)/);
    assert.match(source, /resetValue\(\)/);
    assert.match(source, /\$\{chartRangeLabel\(range\)\} \$\{currency\} price chart/);
    assert.match(source, /history-title">\$\{chartRangeLabel\(range\)\} · \$\{currency\}/);
    assert.match(source, /function renderHistoryPanel\(panel, history, range, \{ currency = 'EUR', priceField = 'price_eur'/);
    assert.match(source, /\['1d', '1w', '1mo', '1y', '5y'\]/);
    assert.match(source, /async function loadCardHistory\(card, range = '1d', \{ force = false, showLoading = true \} = \{\}\)/);
    assert.match(source, /async function refreshOpenHistoryPanels\(container = document, \{ includePreviouslyOpened = false \} = \{\}\)/);
    assert.match(source, /loadCardHistory\(card, panel\.dataset\.requestedRange \|\| '1d', \{ force: true, showLoading: false \}\)/);
    assert.match(source, /mouseenter', \(\) => \{ if \(!usesMobileChartInteraction\(\)\) refreshCardHistory\(\); \}/);
    assert.match(source, /focusin', \(\) => \{ if \(!usesMobileChartInteraction\(\)\) refreshCardHistory\(\); \}/);
    assert.match(source, /panel\.dataset\.requestedRange \|\| '1d'/);
    assert.match(formatting, /'1w': '1-week'/);
    assert.match(source, /function smoothCoordinatePath/);
    assert.match(source, /const hasFixedDayScale/);
    assert.match(source, /formatSessionTime\(sessionStart\.toISOString\(\)\)/);
    assert.match(source, /sessionWindow\(now\)/);
    assert.match(source, /smooth: true/);
    assert.match(source, /\.sort\(\(left, right\) => parseOpenStockDate\(left\._chartTime\)\.getTime\(\) - parseOpenStockDate\(right\._chartTime\)\.getTime\(\)\)/);
    assert.doesNotMatch(source, /history-gap-line|maxGapMs|coordinateSegments|gapSegments/);
    assert.match(source, /renderHistoryPanel\(panel, history, range, \{ currency: 'USD', priceField: 'price', sampleLabel: history\.demo_mode \? 'demo samples' : 'Alpaca bars' \}\)/);
    assert.doesNotMatch(source, /point\.price_usd/);
});

test('one-day charts use a fixed 04:00–20:00 New York scale and fill the width as time passes', async () => {
    const sourceDir = path.join(root, 'www/modules');
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'openstock-day-chart-'));
    fs.writeFileSync(path.join(tempDir, 'package.json'), '{"type":"module"}\n');
    fs.cpSync(sourceDir, path.join(tempDir, 'modules'), { recursive: true });
    try {
        const { createCharts } = await import(pathToFileURL(path.join(tempDir, 'modules/charts.js')).href);
        const { renderHistoryChart } = createCharts({ request: async () => null, historyCache: new Map() });
        // New York is on EDT (UTC-4) here: 10:00 EDT is 6 hours into the 16-hour window, so it sits at 6/16 of the width.
        const now = new Date('2026-09-16T22:00:00Z');
        const html = renderHistoryChart([
            { recorded_at: '2026-09-16T14:00:00Z', price_eur: 100 },
            { recorded_at: '2026-09-16T15:00:00Z', price_eur: 101 }
        ], '1d', { now });
        assert.match(html, /&quot;x&quot;:99/);
        assert.match(html, /<span style="left:0%">04:00<\/span>/);
        assert.match(html, /<span style="left:100%">20:00 ET<\/span>/);
        assert.doesNotMatch(html, /09:00|01:00|22:00/);
        assert.match(html, /class="history-price" data-chart-value data-default-chart-value="€100,00 – €101,00"/);
        assert.match(html, /<span style="left:25%">08:00<\/span><span style="left:50%">12:00<\/span><span style="left:75%">16:00<\/span>/);
    } finally {
        fs.rmSync(tempDir, { recursive: true, force: true });
    }
});

test('dashboard and universe hover-card value labels align with outward gridlines', async () => {
    const sourceDir = path.join(root, 'www/modules');
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'openstock-card-axis-'));
    fs.writeFileSync(path.join(tempDir, 'package.json'), '{\"type\":\"module\"}\n');
    fs.cpSync(sourceDir, path.join(tempDir, 'modules'), { recursive: true });
    try {
        const { createCharts } = await import(pathToFileURL(path.join(tempDir, 'modules/charts.js')).href);
        const { renderHistoryChart } = createCharts({ request: async () => null, historyCache: new Map() });
        const html = renderHistoryChart([
            { recorded_at: '2026-09-16T14:00:00Z', price_usd: 159.49 },
            { recorded_at: '2026-09-16T15:00:00Z', price_usd: 160.44 }
        ], '1d', { now: new Date('2026-09-16T16:00:00Z'), priceField: 'price_usd', currency: 'USD' });
        assert.ok(html.includes('<path class=\"history-grid\" d=\"M0 5H264 M0 41H264 M0 77H264\"/>'));
        assert.ok(html.includes('style=\"top:6.10%\">$160.44</span><span style=\"top:50.00%\">$159.97</span><span style=\"top:93.90%\">$159.49</span>'));
    } finally {
        fs.rmSync(tempDir, { recursive: true, force: true });
    }
});

test('empty 1d charts show Market closed on New York weekends', async () => {
    const sourceDir = path.join(root, 'www/modules');
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'openstock-weekend-chart-'));
    fs.writeFileSync(path.join(tempDir, 'package.json'), '{"type":"module"}\n');
    fs.cpSync(sourceDir, path.join(tempDir, 'modules'), { recursive: true });
    try {
        const { createCharts } = await import(pathToFileURL(path.join(tempDir, 'modules/charts.js')).href);
        const { renderHistoryChart } = createCharts({ request: async () => null, historyCache: new Map() });
        const saturday = new Date('2026-10-03T12:00:00+02:00');
        const monday = new Date('2026-10-05T12:00:00+02:00');
        assert.match(renderHistoryChart([], '1d', { now: saturday }), /market closed/);
        assert.match(renderHistoryChart([{ recorded_at: '2026-10-02T12:00:00Z', price_eur: 100 }], '1d', { now: saturday }), /market closed/);
        assert.match(renderHistoryChart([], '1d', { now: monday }), /collecting price history/);
        assert.match(renderHistoryChart([], '1w', { now: saturday }), /collecting price history/);
        const source = fs.readFileSync(path.join(root, 'www/modules/charts.js'), 'utf8');
        assert.match(source, /history-loading">loading price history/);
    } finally {
        fs.rmSync(tempDir, { recursive: true, force: true });
    }
});

test('dashboard history percentage follows the inspected point and resets to the range return', () => {
    const source = fs.readFileSync(path.join(root, 'www/modules/charts.js'), 'utf8');
    assert.match(source, /data-chart-change/);
    assert.match(source, /data-default-chart-change/);
    assert.match(source, /change: \(point\._chartPrice \/ clean\[0\]._chartPrice - 1\) \* 100/);
    assert.match(source, /updateChange\(point\)/);
    assert.match(source, /resetChange\(\)/);
});

test('dashboard chart popovers remain available briefly while crossing their placement gap', () => {
    const source = fs.readFileSync(path.join(root, 'www/modules/charts.js'), 'utf8');
    assert.match(source, /setTimeout\(\(\) => panel\.classList\.remove\('is-open'\), POPOVER_GRACE_MS\)/);
    assert.match(source, /const POPOVER_GRACE_MS = 200;/);
    assert.match(source, /bindPopoverGrace\(card, panel, usesMobileChartInteraction\)/);
    assert.match(source, /card\.addEventListener\('pointerleave', \(\) => \{ if \(!usesMobileChartInteraction\(\)\) delayPopoverClose\(\); \}\)/);
    assert.match(source, /panel\.addEventListener\('pointerenter', \(\) => \{ if \(!usesMobileChartInteraction\(\)\) cancelPopoverClose\(\); \}\)/);
    assert.match(source, /panel\.addEventListener\('pointerleave', \(\) => \{ if \(!usesMobileChartInteraction\(\)\) delayPopoverClose\(\); \}\)/);
});

test('mobile dashboard charts open on a card click and close when another surface is clicked', () => {
    const source = fs.readFileSync(path.join(root, 'www/modules/charts.js'), 'utf8');
    const styles = fs.readFileSync(path.join(root, 'www/styles.css'), 'utf8');
    assert.match(source, /window\.matchMedia\?\.\('\(hover: none\), \(pointer: coarse\)'\)/);
    assert.match(source, /card\.addEventListener\('click', event =>/);
    assert.match(source, /closeMobilePopovers\(panel\)/);
    assert.match(source, /document\.addEventListener\('click', event =>/);
    assert.doesNotMatch(source, /touchstart/);
    assert.match(styles, /@media\(max-width:640px\).*\.history-popover\.is-open\{display:block\}/);
    assert.doesNotMatch(styles, /@media\(max-width:640px\).*\.stock-card:focus-within \.history-popover/);
});

test('desktop dashboard hover charts are double-sized without changing mobile dimensions', () => {
    const styles = fs.readFileSync(path.join(root, 'www/styles.css'), 'utf8');
    assert.match(styles, /\.history-popover\{[^}]*width:576px/);
    assert.match(styles, /\.history-chart\{display:block;width:100%;height:164px/);
    assert.match(styles, /@media\(max-width:640px\)\{\.history-popover\{[^}]*width:100%[^}]*\}\.history-chart\{height:82px\}/);
    assert.match(styles, /\.history-price\{color:inherit;font-size:inherit;font-weight:inherit\}/);
    assert.match(styles, /\.history-chart \.chart-hover-primary\{font-size:10px\}/);
    assert.match(styles, /@media\(max-width:640px\).*\.history-chart \.chart-hover-primary\{font-size:8px\}.*\.history-chart \.chart-hover-secondary\{font-size:6px\}/);
    assert.match(styles, /\.history-dates span:not\(:first-child\):not\(:last-child\)\{display:none\}/);
});

test('active dashboard hover price keeps the original range typography', () => {
    const styles = fs.readFileSync(path.join(root, 'www/styles.css'), 'utf8');
    assert.match(styles, /\.history-meta,\.history-dates\{color:(?:var\(--ui-muted,#94a3b8\)|#94a3b8);font-size:\.72rem\}/);
    assert.match(styles, /\.history-price\{color:inherit;font-size:inherit;font-weight:inherit\}/);
});

test('dashboard charts provide five position-matched x-axis labels on desktop', async () => {
    const sourceDir = path.join(root, 'www/modules');
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'openstock-axis-ticks-'));
    fs.writeFileSync(path.join(tempDir, 'package.json'), '{"type":"module"}\n');
    fs.cpSync(sourceDir, path.join(tempDir, 'modules'), { recursive: true });
    try {
        const { createCharts } = await import(pathToFileURL(path.join(tempDir, 'modules/charts.js')).href);
        const { renderHistoryChart } = createCharts({ request: async () => null, historyCache: new Map() });
        const now = new Date('2026-09-16T22:00:00Z');
        const html = renderHistoryChart([
            { recorded_at: '2026-09-16T14:00:00Z', price_eur: 100 },
            { recorded_at: '2026-09-16T17:07:30Z', price_eur: 101 }
        ], '1d', { now });
        assert.match(html, /class="history-dates" aria-label="Chart time axis">(?:<span[^>]*>[^<]+<\/span>){5}<\/div>/);
        assert.match(html, /left:25%/);
        assert.match(html, /left:50%/);
        assert.match(html, /left:75%/);
    } finally {
        fs.rmSync(tempDir, { recursive: true, force: true });
    }
});

test('trade price display supports crypto precision and standard stock formatting', () => {
    const journal = fs.readFileSync(path.join(root, 'www/modules/journal.js'), 'utf8');
    assert.match(journal, /maximumFractionDigits: assetType === 'crypto' \? 12 : 2/);
    assert.match(journal, /Number\(value\)\.toFixed\(assetType === 'crypto' \? 12 : 2\)/);
    assert.doesNotMatch(journal, /trade-entry-price|trade-exit-price|journalInputNumber/);
});

test('journal trade records are read-only in the UI', () => {
    const journal = fs.readFileSync(path.join(root, 'www/modules/journal.js'), 'utf8');
    assert.match(journal, /Trade records are read-only/);
    assert.doesNotMatch(journal, /trade-form|data-trade-action|close_quantity|trade-close-quantity/);
});

test('market closures are removed from chart spacing and render as one smooth path', async () => {
    const sourceDir = path.join(root, 'www/modules');
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'openstock-chart-render-'));
    fs.writeFileSync(path.join(tempDir, 'package.json'), '{"type":"module"}\n');
    fs.cpSync(sourceDir, path.join(tempDir, 'modules'), { recursive: true });
    try {
        const { createCharts } = await import(pathToFileURL(path.join(tempDir, 'modules/charts.js')).href);
        const { renderHistoryChart } = createCharts({ request: async () => null, historyCache: new Map() });
        const html = renderHistoryChart([
            { recorded_at: '2026-09-14T08:00:00Z', price_eur: 100 },
            { recorded_at: '2026-09-14T09:00:00Z', price_eur: 101 },
            { recorded_at: '2026-09-15T08:00:00Z', price_eur: 102 },
            { recorded_at: '2026-09-15T09:00:00Z', price_eur: 103 }
        ], '1mo');
        assert.equal((html.match(/class="history-line up"/g) || []).length, 1);
        assert.equal((html.match(/history-gap-line/g) || []).length, 0);
        assert.match(html, /<path class="history-line up" d="M0,/);
        assert.match(html, / C/);
        assert.match(html, /&quot;x&quot;:88/);
        assert.match(html, /&quot;x&quot;:176/);
    } finally {
        fs.rmSync(tempDir, { recursive: true, force: true });
    }
});

test('hover labels compensate for responsive SVG stretching and support three lines', () => {
    const source = fs.readFileSync(path.join(root, 'www/modules/charts.js'), 'utf8');
    const journal = fs.readFileSync(path.join(root, 'www/modules/journal.js'), 'utf8');
    const styles = fs.readFileSync(path.join(root, 'www/styles.css'), 'utf8');
    assert.match(source, /const compensateStretch =/);
    assert.match(source, /text\.setAttribute\('transform', compensateStretch/);
    assert.match(source, /class="chart-hover-tertiary"/);
    assert.doesNotMatch(journal, /const equityDetail/);
    assert.match(journal, /const performanceDetail = point => `\$\{point\.trades\} \$\{point\.trades === 1 \? 'trade' : 'trades'\}`/);
    assert.match(journal, /primary: daily \? journalDayMonthLabel\(point\.at\) : journalMonthLabel\(point\.at\), secondary: '', tertiary: ''/);
    assert.match(journal, /const capitalBase = Number\(initialCapital\)/);
    assert.match(journal, /change: capitalBase > 0 \? \(value \/ capitalBase - 1\) \* 100 : null/);
    assert.match(journal, /renderJournalChart\(analytics, journalChartMode, journalPerformanceChartType, analytics\?\.capital\?\.net_contributions_usd\)/);
    assert.match(styles, /\.journal-equity-curve \.chart-hover-text\{font-size:10px\}/);
    assert.match(journal, /function equityAxisBounds/);
    assert.match(journal, /return `\$\{number > 0 \? '\+' : number < 0 \? '-' : ''\}\$\{journalMoney\(Math\.abs\(number\)\)\}`/);
    assert.match(journal, /class="equity-grid-line"/);
    assert.match(journal, /class="journal-equity-y-labels"/);
    assert.match(journal, /class="journal-equity-x-labels(?:\s[^"]*)?"/);
    assert.match(journal, /function renderDailyPerformance/);
    assert.match(journal, /function renderMonthlyPerformance/);
    assert.match(journal, /<th>Return<\/th>/);
    assert.match(journal, /Number\(row\.pnl_usd\) \/ capitalBase \* 100/);
    assert.match(journal, /Showing up to 15 entries per page/);
    assert.match(journal, /function journalChartControls/);
    assert.match(journal, /data-journal-chart-mode/);
    assert.match(journal, /function renderPerformanceCurve/);
    assert.match(journal, /Avg Daily/);
    assert.match(journal, /Avg Monthly/);
    assert.match(journal, /journal-performance-card/);
    assert.match(journal, /function renderPerformanceDetails/);
    assert.match(journal, /<details class="journal-collapsible journal-performance-details">/);
    assert.match(journal, /Est\. Yearly Profit/);
    assert.match(journal, /chartCard\.insertAdjacentElement\('afterend', performanceCard\)/);
});

test('asset versions derive from the release version and include chart interaction assets', () => {
    const version = require('../package.json').version.replaceAll('.', '\\.');
    const index = fs.readFileSync(path.join(root, 'www/index.html'), 'utf8');
    const styles = fs.readFileSync(path.join(root, 'www/styles.css'), 'utf8');
    assert.match(index, new RegExp(`styles\\.css\\?v=${version}`));
    assert.match(index, new RegExp(`app\\.js\\?v=${version}`));
    assert.match(styles, /\.history-chart \.chart-hover-primary\{font-size:10px\}/);
    assert.match(styles, /\.journal-performance-card \.journal-collapsible-content\{padding:1rem 1\.25rem 1\.25rem\}/);
    assert.match(styles, /\.journal-performance-card \.journal-performance-table\{padding:\.9rem 0 0\}/);
    assert.doesNotMatch(styles, /history-gap-line/);
});

test('journal chart modes use concise labels with no explanatory subtitle', () => {
    const journal = fs.readFileSync(path.join(root, 'www/modules/journal.js'), 'utf8');
    const styles = fs.readFileSync(path.join(root, 'www/styles.css'), 'utf8');
    assert.match(journal, /\['equity', 'Equity'\], \['daily', 'Daily'\], \['monthly', 'Monthly'\]/);
    assert.match(journal, /<header><h1>Trading Journal<\/h1><\/header>/);
    assert.doesNotMatch(journal, /📓/);
    assert.doesNotMatch(journal, /Trades, performance and risk/);
    assert.doesNotMatch(journal, /Current capital and peak equity over time/);
    assert.doesNotMatch(journal, /Realized P\/L in euros, with percentage return on contributed capital/);
    const compactKpis = journal.match(/<div class="journal-kpi-grid journal-kpi-secondary-grid">([\s\S]*?)<\/div>/)?.[1];
    assert.ok(compactKpis);
    assert.deepEqual([...compactKpis.matchAll(/journalKpi\('([^']+)'/g)].map(([, label]) => label), [
        'Available Cash', 'Avg Daily', 'Avg Monthly', 'YTD P/L', 'Est. Yearly Profit', 'Open Positions'
    ]);
    assert.doesNotMatch(journal, /<div class="journal-small">Estimated yearly profit/);
    assert.match(styles, /\.journal-chart-controls \.history-range\{min-width:0;min-height:0;padding:\.33rem \.38rem;font-size:\.65rem\}/);
    assert.match(journal, /function journalAxisMoney/);
    assert.match(journal, /\$\{sign\}\$\$\{Math\.round\(Math\.abs\(amount\) \/ 1000\)\}k/);
    assert.match(journal, /left = 40, right = 12/);
    assert.match(styles, /\.journal-equity-y-labels span\{position:absolute;right:95\.5%;/);
    assert.match(styles, /\.journal-equity-curve\{height:140px\}/);
    assert.match(styles, /\.journal-equity-chart\{margin-bottom:10px\}\.journal-equity-x-labels\{bottom:-6px\}/);
    assert.doesNotMatch(journal, /journal-chart-scale|Hover or focus for/);
});

test('mobile equity-curve date labels keep the last date and drop the colliding neighbour', () => {
    const journal = fs.readFileSync(path.join(root, 'www/modules/journal.js'), 'utf8');
    const styles = fs.readFileSync(path.join(root, 'www/styles.css'), 'utf8');
    assert.match(journal, /Array\.from\(\{ length: 12 \}/);
    assert.match(journal, /journalDayMonthLabel\(new Date\(firstTime \+ timeRange \* ratio\)\.toISOString\(\)\)/);
    assert.match(journal, /function journalDayMonthLabel\(value\) \{[\s\S]*toLocaleDateString\('en-GB', \{ day: 'numeric', month: 'short' \}\)/);
    assert.doesNotMatch(journal.match(/function journalDayMonthLabel[^}]*\}/)[0], /Europe\/Berlin/);
    assert.match(styles, /@media\(max-width:640px\)\{\.journal-equity-x-labels\.equity-x-labels span:nth-child\(even\)\{display:none\}\.journal-equity-x-labels\.equity-x-labels span:nth-last-child\(2\)\{display:none\}\.journal-equity-x-labels\.equity-x-labels span:last-child\{display:block\}\}/);
});
