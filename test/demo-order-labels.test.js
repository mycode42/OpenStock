'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

test('demo Configure labels every order switch as simulated, never as a real order', () => {
    const source = fs.readFileSync(path.join(__dirname, '..', 'www', 'modules', 'config.js'), 'utf8');
    assert.match(source, /inDemoMode\(\) \? 'Simulated order' : 'Real order'/);
    assert.match(source, /inDemoMode\(\) \? 'with simulated orders' : 'with real orders'/);
    assert.match(source, /Simulated order armed on the demo account/);
    assert.doesNotMatch(source, /Real order armed on the demo account/);
    assert.match(source, /Simulated demo orders never reach a broker; in a local demo they are saved in data\/demo\/openstock\.db, and the public demo is read-only/);
    assert.doesNotMatch(source, /Demo orders stay in this browser session/);
});

test('expanded demo alert rows keep Simulated order and the budget from colliding', () => {
    const source = fs.readFileSync(path.join(__dirname, '..', 'www', 'modules', 'config.js'), 'utf8');
    const css = fs.readFileSync(path.join(__dirname, '..', 'www', 'styles.css'), 'utf8');
    assert.match(source, /<div class="config-alert-heading"><div><strong>Price and percentage alerts<\/strong>/);
    assert.doesNotMatch(source, /config-alert-heading[\s\S]{0,240}positionSummary\(stock\)/);
    assert.match(css, /#page-config \.config-zone-order \{ display: grid; grid-template-columns: max-content minmax\(6\.75rem, 1fr\) minmax\(7\.4rem, 118px\); column-gap: 0\.75rem;/);
    assert.doesNotMatch(css, /#page-config \.config-zone-order \{ display: grid; grid-template-columns: 96px minmax\(0, 1fr\) 118px; \}/);
    assert.match(css, /#page-config \.config-real-order \{[^}]*min-width: max-content;/);
});

test('Configure price-alert order notes sit on their own full-width line below the inputs', () => {
    const source = fs.readFileSync(path.join(__dirname, '..', 'www', 'modules', 'config.js'), 'utf8');
    const css = fs.readFileSync(path.join(__dirname, '..', 'www', 'styles.css'), 'utf8');
    assert.match(source, /<small class="config-order-note">Order \$\{escapeHtml\(order\.status\)\}/);
    assert.match(css, /#page-config \.config-zone-fields \{ flex-wrap: wrap; \}/);
    assert.doesNotMatch(css, /#page-config \.config-zone-fields \{ flex-wrap: nowrap; \}/);
    assert.match(css, /#page-config \.config-zone-fields \.config-order-note \{ flex: 1 0 100%; \}/);
    assert.match(css, /#page-config \.config-percent-row \.config-zone-fields \.config-order-note \{ grid-column: 1 \/ -1; \}/);
    assert.match(css, /@media \(max-width: 640px\) \{[\s\S]*#page-config \.config-zone-fields \.config-order-note \{ grid-column: 1 \/ -1; \}/);
    assert.match(css, /grid-template-columns: minmax\(0, 1fr\) 128px minmax\(22\.5rem, 392px\) 196px;/);
});

test('saved percentage-alert rows keep the description readable just above the stacked layout', () => {
    const css = fs.readFileSync(path.join(__dirname, '..', 'www', 'styles.css'), 'utf8');
    assert.match(css, /@media \(max-width: 1199px\) and \(min-width: 1101px\) \{\s*#page-config \.config-percent-row \.config-zone-fields \{ grid-template-columns: minmax\(0, 1fr\); \}/);
    assert.match(css, /#page-config \.config-percent-row \.config-zone-fields \{ grid-template-columns: minmax\(0, 1fr\) var\(--amount-w\); \}/);
    assert.match(css, /#page-config \.config-zone-order \{ display: grid; grid-template-columns: max-content minmax\(6\.75rem, 1fr\) minmax\(7\.4rem, 118px\); column-gap: 0\.75rem;/);
    assert.match(css, /#page-config \.config-zone-fields \.config-order-note \{ flex: 1 0 100%; \}/);
});

test('research entry and exit rules wrap in a single full-width column', () => {
    const css = fs.readFileSync(path.join(__dirname, '..', 'www', 'styles.css'), 'utf8');
    assert.match(css, /\.lab-rules-grid\{display:grid;grid-template-columns:minmax\(0,1fr\);gap:1rem;font-size:\.9em\}/);
    assert.match(css, /\.lab-rule-list li\{white-space:normal;overflow:visible;text-overflow:clip;overflow-wrap:break-word;word-break:normal\}/);
    assert.doesNotMatch(css, /\.lab-rules-grid\{[^}]*1fr 1fr/);
    assert.doesNotMatch(css, /\.lab-rule-list li\{[^}]*ellipsis/);
    assert.doesNotMatch(css, /\.lab-rule-list li\{[^}]*line-clamp/);
});

test('the Smart coordinator rules keep whole words and a single column in the narrow panel', () => {
    const css = fs.readFileSync(path.join(__dirname, '..', 'www', 'styles.css'), 'utf8');
    assert.match(css, /\.algo-strategy-panel \.algo-smart-rules\{grid-template-columns:1fr\}/);
    assert.match(css, /word-break:normal/);
    assert.match(css, /hyphens:manual/);
});
