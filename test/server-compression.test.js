const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const zlib = require('node:zlib');
const { createApp } = require('../server');

test('Algo Trader API responses are gzip-compressed and remain no-store', async t => {
  const previousNodeEnv = process.env.NODE_ENV;
  process.env.NODE_ENV = 'test';
  let app;
  try { app = createApp({ db: {}, demoMode: false, algoTraderRoot: '/tmp/openstock-compression-test' }); }
  finally { if (previousNodeEnv === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = previousNodeEnv; }
  app.get('/api/algo-trader/compression-test', (_req, res) => res.json({ value: 'x'.repeat(8192) }));
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve, reject) => { server.once('listening', resolve); server.once('error', reject); });
  t.after(() => new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve())));
  const result = await new Promise((resolve, reject) => {
    const request = http.get({ hostname: '127.0.0.1', port: server.address().port, path: '/api/algo-trader/compression-test', headers: { 'Accept-Encoding': 'gzip' } }, response => {
      const chunks = [];
      response.on('data', chunk => chunks.push(chunk));
      response.on('end', () => resolve({ headers: response.headers, compressed: Buffer.concat(chunks) }));
    });
    request.on('error', reject);
  });
  assert.equal(result.headers['content-encoding'], 'gzip');
  assert.match(result.headers.vary || '', /accept-encoding/i);
  assert.match(result.headers['cache-control'] || '', /no-store/);
  const decoded = JSON.parse(zlib.gunzipSync(result.compressed).toString('utf8'));
  assert.equal(decoded.value.length, 8192);
  assert.ok(result.compressed.length < 1024);
});
