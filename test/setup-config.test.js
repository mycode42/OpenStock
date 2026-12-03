const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const dotenv = require('dotenv');
const orders = require('../lib/alpaca-orders');
const { AlpacaClient } = require('../lib/brokers/alpaca');

test('starter environment defaults the manual account to live while keeping live orders locked', () => {
    const example = fs.readFileSync(path.join(__dirname, '..', '.env.example'), 'utf8');
    const config = dotenv.parse(example);

    assert.equal(config.ALPACA_MANUAL_BASE_URL, 'https://api.alpaca.markets/v2');
    assert.equal(orders.tradingMode(config), 'live');
    assert.equal(orders.orderSettings(config).liveAllowed, false);
    assert.notEqual(config.ALPACA_ALLOW_LIVE, '1');
    assert.equal(config.OPENSTOCK_ORDER_TOKEN, '');
    assert.equal(new AlpacaClient({ env: {} }).tradingBaseUrl, 'https://api.alpaca.markets/v2');
    assert.equal(orders.tradingMode({}), 'live');
});
