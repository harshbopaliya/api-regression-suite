// Checkout: order creation, Idempotency-Key semantics, concurrency, inventory, payment decline,
// price freshness.
import assert from 'node:assert/strict';
import { cartWith, checkout, overlapped, suite, withShop } from './helpers/harness.js';

const stockOf = async (api, id) => (await api.anon.get(`/v1/products/${id}`)).body.stock;

suite(import.meta.url, 'checkout', (test) => {
  test('checkout creates a paid order and closes the cart', withShop(async ({ alice, payments }) => {
    const c = await cartWith(alice, [['p001', 1], ['p002', 2]]);
    const r = await checkout(alice, c.id, 'k1');
    assert.equal(r.status, 201);
    assert.equal(r.body.status, 'paid');
    assert.equal(r.body.cart_id, c.id);
    assert.deepEqual(r.body.lines.map((l) => [l.product_id, l.quantity]), [['p001', 1], ['p002', 2]]);
    assert.equal(r.body.created_at, '2026-06-01T12:00:00.000Z'); // injected clock
    assert.equal((await alice.get(`/v1/carts/${c.id}`)).body.status, 'checked_out');
    assert.equal(payments.calls, 1);
  }));

  test('checkout decrements stock by exactly the ordered quantities', withShop(async ({ api, alice }) => {
    const c = await cartWith(alice, [['p001', 3], ['p002', 1]]);
    assert.equal((await checkout(alice, c.id, 'k1')).status, 201);
    assert.deepEqual([await stockOf(api, 'p001'), await stockOf(api, 'p002')], [47, 199]);
  }));

  test('after the last unit is sold, nobody else can add it', withShop(async ({ alice, bob }) => {
    const c = await cartWith(alice, [['p004', 1]]);
    assert.equal((await checkout(alice, c.id, 'k1')).status, 201);
    const b = await cartWith(bob);
    const r = await bob.post(`/v1/carts/${b.id}/items`, { product_id: 'p004', quantity: 1 });
    assert.equal(r.status, 409);
  }));

  test('a missing Idempotency-Key is 400 and creates nothing', withShop(async ({ alice, payments }) => {
    const c = await cartWith(alice, [['p001', 1]]);
    const r = await checkout(alice, c.id, null);
    assert.equal(r.status, 400);
    assert.equal(payments.calls, 0);
    assert.equal((await alice.get('/v1/orders')).body.total, 0);
  }));

  test('retrying with the same key replays the same order (no second order, no second charge)', withShop(async ({ alice, payments }) => {
    const c = await cartWith(alice, [['p001', 1]]);
    const first = await checkout(alice, c.id, 'k1');
    const retry = await checkout(alice, c.id, 'k1');
    assert.equal(retry.status, 201);
    assert.deepEqual(retry.body, first.body);
    assert.equal(retry.headers.get('idempotent-replayed'), 'true');
    assert.equal(first.headers.get('idempotent-replayed'), null);
    assert.equal(payments.calls, 1);
    assert.equal((await alice.get('/v1/orders')).body.total, 1);
  }));

  test('reusing a key with a different body is 422 idempotency_key_reused', withShop(async ({ alice }) => {
    const c = await cartWith(alice, [['p001', 1]]);
    await checkout(alice, c.id, 'k1');
    const r = await checkout(alice, c.id, 'k1', { payment_token: 'tok_other' });
    assert.equal(r.status, 422);
    assert.equal(r.body.error.code, 'idempotency_key_reused');
  }));

  test('a new key on an already checked-out cart is 409 cart_closed', withShop(async ({ alice }) => {
    const c = await cartWith(alice, [['p001', 1]]);
    await checkout(alice, c.id, 'k1');
    const r = await checkout(alice, c.id, 'k2');
    assert.equal(r.status, 409);
    assert.equal(r.body.error.code, 'cart_closed');
  }));

  test('keys are scoped per user: the same key string from bob is a different request', withShop(async ({ alice, bob }) => {
    const a = await cartWith(alice, [['p001', 1]]);
    const b = await cartWith(bob, [['p002', 1]]);
    const ra = await checkout(alice, a.id, 'shared-key');
    const rb = await checkout(bob, b.id, 'shared-key');
    assert.deepEqual([ra.status, rb.status], [201, 201]);
    assert.notEqual(ra.body.id, rb.body.id);
  }));

  test('a non-final failure does not burn the key: 422 empty cart, then the same key succeeds', withShop(async ({ alice }) => {
    const c = await cartWith(alice);
    assert.equal((await checkout(alice, c.id, 'k1')).status, 422);
    await alice.post(`/v1/carts/${c.id}/items`, { product_id: 'p001', quantity: 1 });
    assert.equal((await checkout(alice, c.id, 'k1')).status, 201);
  }));

  test('concurrency: 8 simultaneous requests with one key produce exactly one order and one charge', withShop(async (shop) => {
    const { api, alice, payments } = shop;
    const c = await cartWith(alice, [['p001', 2]]);
    const rs = await overlapped(shop, Array.from({ length: 8 }, () => () => checkout(alice, c.id, 'same-key')));
    const ok = rs.filter((r) => r.status === 201);
    // The barrier guarantees real overlap, so exactly one request owns the key and 7 see it in progress.
    assert.equal(ok.length, 1);
    for (const r of rs.filter((x) => x.status !== 201)) {
      assert.equal(r.status, 409);
      assert.equal(r.body.error.code, 'request_in_progress');
    }
    assert.equal(payments.calls, 1);
    assert.equal((await alice.get('/v1/orders')).body.total, 1);
    assert.equal(await stockOf(api, 'p001'), 48);
  }));

  test('concurrency: two different keys on one cart at once -> one order, one 409', withShop(async (shop) => {
    const { alice, payments } = shop;
    const c = await cartWith(alice, [['p001', 1]]);
    const rs = await overlapped(shop, [() => checkout(alice, c.id, 'tab-1'), () => checkout(alice, c.id, 'tab-2')]);
    assert.deepEqual(rs.map((r) => r.status).sort(), [201, 409]);
    assert.equal(payments.calls, 1);
    assert.equal((await alice.get('/v1/orders')).body.total, 1);
  }));

  test('concurrency: two buyers race for the last unit -> one order, stock never negative', withShop(async (shop) => {
    const { api, alice, bob } = shop;
    const a = await cartWith(alice, [['p004', 1]]);
    const b = await cartWith(bob, [['p004', 1]]);
    const rs = await overlapped(shop, [() => checkout(alice, a.id, 'ka'), () => checkout(bob, b.id, 'kb')]);
    assert.deepEqual(rs.map((r) => r.status).sort(), [201, 409]);
    assert.equal(rs.find((r) => r.status === 409).body.error.code, 'insufficient_stock');
    assert.equal(await stockOf(api, 'p004'), 0);
  }));

  test('stock that ran out after adding to cart is 409 at checkout and nothing is charged', withShop(async ({ alice, admin, payments }) => {
    const c = await cartWith(alice, [['p001', 5]]);
    await admin.patch('/v1/admin/products/p001', { stock: 4 });
    const r = await checkout(alice, c.id, 'k1');
    assert.equal(r.status, 409);
    assert.equal(r.body.error.code, 'insufficient_stock');
    assert.equal(payments.calls, 0);
  }));

  test('a declined payment is 402, restores stock, reopens the cart, and is replayed for the same key', withShop(async ({ api, alice, payments }) => {
    const c = await cartWith(alice, [['p001', 2]]);
    const r = await checkout(alice, c.id, 'k1', { payment_token: 'tok_declined' });
    assert.equal(r.status, 402);
    assert.equal(r.body.error.code, 'payment_declined');
    assert.equal(await stockOf(api, 'p001'), 50);
    assert.equal((await alice.get(`/v1/carts/${c.id}`)).body.status, 'open');
    const replay = await checkout(alice, c.id, 'k1', { payment_token: 'tok_declined' });
    assert.equal(replay.status, 402);
    assert.equal(payments.calls, 1);
    const fresh = await checkout(alice, c.id, 'k2');
    assert.equal(fresh.status, 201);
    assert.equal(await stockOf(api, 'p001'), 48);
  }));

  test('the order uses the current price, not the price when the item was added', withShop(async ({ alice, admin }) => {
    const c = await cartWith(alice, [['p002', 2]]);
    await admin.patch('/v1/admin/products/p002', { price_cents: 1499 });
    const cart = (await alice.get(`/v1/carts/${c.id}`)).body;
    assert.equal(cart.lines[0].unit_price_cents, 1499);
    const o = await checkout(alice, c.id, 'k1');
    assert.equal(o.body.lines[0].unit_price_cents, 1499);
    assert.deepEqual(o.body.totals, cart.totals);
  }));

  test('an empty cart is 422 cart_empty', withShop(async ({ alice }) => {
    const c = await cartWith(alice);
    const r = await checkout(alice, c.id, 'k1');
    assert.equal(r.status, 422);
    assert.equal(r.body.error.code, 'cart_empty');
  }));

  test('invalid shipping addresses are 400 with details', withShop(async ({ alice, payments }) => {
    const c = await cartWith(alice, [['p001', 1]]);
    for (const shipping_address of [{}, { line1: '1', city: 'x', postal_code: '1', country: 'FR' }, 'nowhere', null]) {
      const r = await checkout(alice, c.id, `k-${JSON.stringify(shipping_address)}`, { shipping_address });
      assert.equal(r.status, 400, JSON.stringify(shipping_address));
      assert.ok(r.body.error.details.length > 0);
    }
    assert.equal(payments.calls, 0);
  }));
});
