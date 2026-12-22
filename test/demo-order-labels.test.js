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
});

test('the Smart coordinator rules keep whole words and a single column in the narrow panel', () => {
    const css = fs.readFileSync(path.join(__dirname, '..', 'www', 'styles.css'), 'utf8');
    assert.match(css, /\.algo-strategy-panel \.algo-smart-rules\{grid-template-columns:1fr\}/);
    assert.match(css, /word-break:normal/);
    assert.match(css, /hyphens:manual/);
});
