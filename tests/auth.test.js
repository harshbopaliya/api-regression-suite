// Auth and authorization: 401 for missing/invalid tokens, BOLA (object-level authorization) on
// carts and orders, 403 on admin routes.
import assert from 'node:assert/strict';
import { cartWith, checkout, suite, withShop } from './helpers/harness.js';

const PROTECTED = [
  ['POST', '/v1/carts'],
  ['GET', '/v1/carts/cart_0001'],
  ['POST', '/v1/carts/cart_0001/items', { product_id: 'p001', quantity: 1 }],
  ['PATCH', '/v1/carts/cart_0001/items/p001', { quantity: 1 }],
  ['DELETE', '/v1/carts/cart_0001/items/p001'],
  ['PUT', '/v1/carts/cart_0001/coupon', { code: 'SAVE10' }],
  ['DELETE', '/v1/carts/cart_0001/coupon'],
  ['POST', '/v1/carts/cart_0001/checkout', {}],
  ['GET', '/v1/orders'],
  ['GET', '/v1/orders/ord_0001'],
  ['PATCH', '/v1/admin/products/p001', { stock: 1 }],
];

suite(import.meta.url, 'auth', (test) => {
  test('every protected endpoint is 401 without a token', withShop(async ({ api }) => {
    for (const [method, path, body] of PROTECTED) {
      const r = await api.request(method, path, { body });
      assert.equal(r.status, 401, `${method} ${path}`);
      assert.equal(r.body.error.code, 'unauthorized');
    }
  }));

  test('malformed or unknown Authorization headers are 401', withShop(async ({ api }) => {
    for (const authorization of ['Bearer', 'Bearer ', 'Basic dG9rX2FsaWNl', 'tok_alice', 'Bearer tok_alice extra', 'Bearer tok_mallory']) {
      const r = await api.request('POST', '/v1/carts', { headers: { authorization } });
      assert.equal(r.status, 401, authorization);
    }
  }));

  test("BOLA: bob cannot read alice's cart (404, same body as a missing cart)", withShop(async ({ alice, bob }) => {
    const c = await cartWith(alice, [['p001', 1]]);
    const theirs = await bob.get(`/v1/carts/${c.id}`);
    const missing = await bob.get('/v1/carts/cart_9999');
    assert.equal(theirs.status, 404);
    assert.deepEqual(theirs.body, missing.body, 'response must not reveal that the cart exists');
  }));

  test("BOLA: bob cannot modify alice's cart in any way, and it is unchanged afterwards", withShop(async ({ alice, bob }) => {
    const c = await cartWith(alice, [['p001', 1]]);
    const before = (await alice.get(`/v1/carts/${c.id}`)).body;
    const attempts = [
      await bob.post(`/v1/carts/${c.id}/items`, { product_id: 'p002', quantity: 1 }),
      await bob.patch(`/v1/carts/${c.id}/items/p001`, { quantity: 9 }),
      await bob.put(`/v1/carts/${c.id}/coupon`, { code: 'SAVE10' }),
      await bob.delete(`/v1/carts/${c.id}/items/p001`),
    ];
    assert.deepEqual(attempts.map((r) => r.status), [404, 404, 404, 404]);
    assert.deepEqual((await alice.get(`/v1/carts/${c.id}`)).body, before);
  }));

  test("BOLA: bob cannot check out alice's cart", withShop(async ({ alice, bob, payments }) => {
    const c = await cartWith(alice, [['p001', 1]]);
    const r = await checkout(bob, c.id, 'bob-key');
    assert.equal(r.status, 404);
    assert.equal(payments.calls, 0);
    assert.equal((await alice.get(`/v1/carts/${c.id}`)).body.status, 'open');
  }));

  test("BOLA: bob cannot read alice's order, and his order list is empty", withShop(async ({ alice, bob }) => {
    const c = await cartWith(alice, [['p001', 1]]);
    const o = await checkout(alice, c.id, 'k1');
    assert.equal((await bob.get(`/v1/orders/${o.body.id}`)).status, 404);
    assert.equal((await bob.get('/v1/orders')).body.total, 0);
    assert.equal((await alice.get('/v1/orders')).body.total, 1);
  }));

  test('a customer cannot use the admin API (403) and nothing changes', withShop(async ({ api, alice }) => {
    const r = await alice.patch('/v1/admin/products/p001', { price_cents: 1 });
    assert.equal(r.status, 403);
    assert.equal(r.body.error.code, 'forbidden');
    assert.equal((await api.anon.get('/v1/products/p001')).body.price_cents, 8999);
  }));

  test('an admin can update price and stock', withShop(async ({ admin }) => {
    const r = await admin.patch('/v1/admin/products/p001', { price_cents: 7999, stock: 3 });
    assert.equal(r.status, 200);
    assert.deepEqual([r.body.price_cents, r.body.stock], [7999, 3]);
  }));
});
