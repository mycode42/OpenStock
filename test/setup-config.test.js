const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const dotenv = require('dotenv');
const orders = require('../lib/alpaca-orders');

test('starter environment keeps the manual account on paper until live is explicitly enabled', () => {
    const example = fs.readFileSync(path.join(__dirname, '..', '.env.example'), 'utf8');
    const config = dotenv.parse(example);

    assert.equal(config.ALPACA_MANUAL_BASE_URL, 'https://paper-api.alpaca.markets/v2');
    assert.equal(orders.tradingMode(config), 'paper');
    assert.notEqual(config.ALPACA_ALLOW_LIVE, '1');
    assert.equal(config.OPENSTOCK_ORDER_TOKEN, '');
});
