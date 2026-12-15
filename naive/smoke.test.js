// NAIVE BASELINE: what an "it has tests" API suite often looks like (a Postman-style smoke run).
//   * one shared server and shared state for the whole file
//   * tests depend on each other's side effects (cartId/orderId from earlier tests)
//   * real wall clock, a "wait for the server" sleep
//   * happy paths only, status codes only, no schema validation
// It exists to be measured against tests/: which regressions it misses, and how it behaves when
// its order is shuffled (TEST_SEED).
import assert from 'node:assert/strict';
import { after, before } from 'node:test';
import { createApp } from '../src/app.js';
import { suite } from '../tests/helpers/harness.js';

let base;
let server;
let cartId;
let orderId;
const H = { authorization: 'Bearer tok_alice', 'content-type': 'application/json' };
const call = async (method, path, body, headers = H) => {
  const r = await fetch(base + path, { method, headers, body: body && JSON.stringify(body) });
  return { status: r.status, body: await r.json().catch(() => null) };
};

before(async () => {
  server = createApp({ target: process.env.TARGET }).app.listen(0);
  await new Promise((r) => setTimeout(r, 100)); // "wait for the server to come up"
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => { server.closeAllConnections(); server.close(); });

suite(import.meta.url, 'naive smoke', (test) => {
  test('list products', async () => {
    const r = await call('GET', '/v1/products');
    assert.equal(r.status, 200);
    assert.ok(r.body.items.length > 0);
  });
  test('get product', async () => {
    assert.equal((await call('GET', '/v1/products/p001')).status, 200);
  });
  test('create cart', async () => {
    const r = await call('POST', '/v1/carts');
    assert.equal(r.status, 201);
    cartId = r.body.id;
  });
  test('add item', async () => {
    assert.equal((await call('POST', `/v1/carts/${cartId}/items`, { product_id: 'p001', quantity: 2 })).status, 201);
  });
  test('update item', async () => {
    assert.equal((await call('PATCH', `/v1/carts/${cartId}/items/p001`, { quantity: 1 })).status, 200);
  });
  test('apply coupon', async () => {
    assert.equal((await call('PUT', `/v1/carts/${cartId}/coupon`, { code: 'FIVEOFF' })).status, 200);
  });
  test('get cart', async () => {
    const r = await call('GET', `/v1/carts/${cartId}`);
    assert.equal(r.status, 200);
    assert.ok(r.body.totals.total_cents > 0);
  });
  test('checkout', async () => {
    const r = await call('POST', `/v1/carts/${cartId}/checkout`,
      { shipping_address: { line1: '1 Main', city: 'X', postal_code: '1', country: 'US' }, payment_token: 'tok_visa' },
      { ...H, 'idempotency-key': `key-${Date.now()}` });
    assert.equal(r.status, 201);
    orderId = r.body.id;
  });
  test('get order', async () => {
    assert.equal((await call('GET', `/v1/orders/${orderId}`)).status, 200);
  });
  test('no token is rejected', async () => {
    assert.equal((await call('POST', '/v1/carts', undefined, {})).status, 401);
  });
});
