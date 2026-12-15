// Contract tests: drive every operation through every documented status code and validate each
// real response (status, content-type, body) against openapi.yaml with Ajv.
import assert from 'node:assert/strict';
import { ADDRESS, cartWith, checkout, startShop, suite, withShop } from './helpers/harness.js';
import { documented, validateResponse, violations } from './helpers/contract.js';

// Each tour: (shop) => [[expectedStatus, () => request], ...] built lazily so steps can use earlier results.
const TOURS = {
  listProducts: async ({ api }) => [
    [200, () => api.anon.get('/v1/products')],
    [200, () => api.anon.get('/v1/products?limit=50')],
    [200, () => api.anon.get('/v1/products?limit=5&offset=20')],
    [200, () => api.anon.get('/v1/products?offset=999')],
    [400, () => api.anon.get('/v1/products?limit=0')],
    [400, () => api.anon.get('/v1/products?limit=abc')],
  ],
  getProduct: async ({ api }) => [
    [200, () => api.anon.get('/v1/products/p001')],
    [404, () => api.anon.get('/v1/products/nope')],
  ],
  createCart: async ({ api, alice }) => [
    [201, () => alice.post('/v1/carts')],
    [401, () => api.anon.post('/v1/carts')],
    [401, () => api.as('tok_forged').post('/v1/carts')],
  ],
  getCart: async ({ api, alice, bob }) => {
    const empty = await cartWith(alice);
    const full = await cartWith(alice, [['p007', 3], ['p002', 1]]);
    await alice.put(`/v1/carts/${full.id}/coupon`, { code: 'SAVE10' });
    return [
      [200, () => alice.get(`/v1/carts/${empty.id}`)],
      [200, () => alice.get(`/v1/carts/${full.id}`)],
      [401, () => api.anon.get(`/v1/carts/${full.id}`)],
      [404, () => alice.get('/v1/carts/cart_9999')],
      [404, () => bob.get(`/v1/carts/${full.id}`)],
    ];
  },
  addCartItem: async ({ api, alice, bob }) => {
    const c = await cartWith(alice);
    return [
      [201, () => alice.post(`/v1/carts/${c.id}/items`, { product_id: 'p007', quantity: 1 })],
      [201, () => alice.post(`/v1/carts/${c.id}/items`, { product_id: 'p007', quantity: 2 })],
      [400, () => alice.post(`/v1/carts/${c.id}/items`, { product_id: 'p001', quantity: 0 })],
      [400, () => alice.post(`/v1/carts/${c.id}/items`, { quantity: 1 })],
      [400, () => alice.raw('POST', `/v1/carts/${c.id}/items`, '{"product_id": "p001",')],
      [401, () => api.anon.post(`/v1/carts/${c.id}/items`, { product_id: 'p001', quantity: 1 })],
      [404, () => alice.post(`/v1/carts/${c.id}/items`, { product_id: 'nope', quantity: 1 })],
      [404, () => bob.post(`/v1/carts/${c.id}/items`, { product_id: 'p001', quantity: 1 })],
      [409, () => alice.post(`/v1/carts/${c.id}/items`, { product_id: 'p005', quantity: 1 })],
    ];
  },
  updateCartItem: async ({ api, alice }) => {
    const c = await cartWith(alice, [['p001', 1], ['p004', 1]]);
    return [
      [200, () => alice.patch(`/v1/carts/${c.id}/items/p001`, { quantity: 4 })],
      [400, () => alice.patch(`/v1/carts/${c.id}/items/p001`, { quantity: 'many' })],
      [401, () => api.anon.patch(`/v1/carts/${c.id}/items/p001`, { quantity: 2 })],
      [404, () => alice.patch(`/v1/carts/${c.id}/items/p002`, { quantity: 2 })],
      [409, () => alice.patch(`/v1/carts/${c.id}/items/p004`, { quantity: 2 })],
    ];
  },
  removeCartItem: async ({ api, alice }) => {
    const c = await cartWith(alice, [['p001', 1], ['p002', 1]]);
    const done = await cartWith(alice, [['p002', 1]]);
    await checkout(alice, done.id, 'k-remove');
    return [
      [200, () => alice.delete(`/v1/carts/${c.id}/items/p001`)],
      [401, () => api.anon.delete(`/v1/carts/${c.id}/items/p002`)],
      [404, () => alice.delete(`/v1/carts/${c.id}/items/p001`)],
      [409, () => alice.delete(`/v1/carts/${done.id}/items/p002`)],
    ];
  },
  applyCoupon: async ({ api, alice }) => {
    const c = await cartWith(alice, [['p001', 1]]);
    const small = await cartWith(alice, [['p006', 1]]);
    return [
      [200, () => alice.put(`/v1/carts/${c.id}/coupon`, { code: 'SAVE10' })],
      [400, () => alice.put(`/v1/carts/${c.id}/coupon`, { code: '' })],
      [401, () => api.anon.put(`/v1/carts/${c.id}/coupon`, { code: 'SAVE10' })],
      [404, () => alice.put(`/v1/carts/${small.id}/coupon`, { code: 'BOGUS' })],
      [409, () => alice.put(`/v1/carts/${c.id}/coupon`, { code: 'FIVEOFF' })],
      [422, () => alice.put(`/v1/carts/${small.id}/coupon`, { code: 'SPRING25' })],
      [422, () => alice.put(`/v1/carts/${small.id}/coupon`, { code: 'FIVEOFF' })],
    ];
  },
  removeCoupon: async ({ api, alice }) => {
    const c = await cartWith(alice, [['p001', 1]]);
    await alice.put(`/v1/carts/${c.id}/coupon`, { code: 'SAVE10' });
    const done = await cartWith(alice, [['p002', 1]]);
    await checkout(alice, done.id, 'k-rc');
    return [
      [200, () => alice.delete(`/v1/carts/${c.id}/coupon`)],
      [401, () => api.anon.delete(`/v1/carts/${c.id}/coupon`)],
      [404, () => alice.delete(`/v1/carts/${c.id}/coupon`)],
      [409, () => alice.delete(`/v1/carts/${done.id}/coupon`)],
    ];
  },
  checkout: async ({ api, alice, bob }) => {
    const c = await cartWith(alice, [['p007', 1]]);
    const c2 = await cartWith(alice, [['p001', 1], ['p007', 2]]);
    await alice.put(`/v1/carts/${c2.id}/coupon`, { code: 'SAVE10' });
    const empty = await cartWith(alice);
    const declined = await cartWith(alice, [['p002', 1]]);
    return [
      [201, () => checkout(alice, c.id, 'k1')],
      [201, () => checkout(alice, c.id, 'k1')], // replay
      [201, () => checkout(alice, c2.id, 'k2')],
      [400, () => checkout(alice, declined.id, null)],
      [400, () => checkout(alice, declined.id, 'k3', { shipping_address: { ...ADDRESS, country: 'FR' } })],
      [401, () => checkout(api.anon, c.id, 'k4')],
      [402, () => checkout(alice, declined.id, 'k5', { payment_token: 'tok_declined' })],
      [404, () => checkout(bob, declined.id, 'k6')],
      [409, () => checkout(alice, c.id, 'k7')],
      [422, () => checkout(alice, empty.id, 'k8')],
      [422, () => checkout(alice, c.id, 'k1', { payment_token: 'tok_other' })],
    ];
  },
  listOrders: async ({ api, alice }) => {
    const c = await cartWith(alice, [['p007', 1]]);
    await checkout(alice, c.id, 'k-lo');
    return [
      [200, () => alice.get('/v1/orders')],
      [200, () => alice.get('/v1/orders?limit=1&offset=1')],
      [400, () => alice.get('/v1/orders?limit=51')],
      [401, () => api.anon.get('/v1/orders')],
    ];
  },
  getOrder: async ({ api, alice, bob }) => {
    const c = await cartWith(alice, [['p007', 1]]);
    const o = await checkout(alice, c.id, 'k-go');
    return [
      [200, () => alice.get(`/v1/orders/${o.body.id}`)],
      [401, () => api.anon.get(`/v1/orders/${o.body.id}`)],
      [404, () => bob.get(`/v1/orders/${o.body.id}`)],
      [404, () => alice.get('/v1/orders/ord_9999')],
    ];
  },
  adminUpdateProduct: async ({ api, alice, admin }) => [
    [200, () => admin.patch('/v1/admin/products/p001', { price_cents: 7999, stock: 3 })],
    [400, () => admin.patch('/v1/admin/products/p001', { price_cents: 0 })],
    [400, () => admin.patch('/v1/admin/products/p001', {})],
    [401, () => api.anon.patch('/v1/admin/products/p001', { stock: 1 })],
    [403, () => alice.patch('/v1/admin/products/p001', { stock: 1 })],
    [404, () => admin.patch('/v1/admin/products/nope', { stock: 1 })],
  ],
};

async function runTour(shop, name) {
  const steps = await TOURS[name](shop);
  const first = shop.log.length;
  const seen = new Set();
  for (const [expected, call] of steps) {
    const res = await call();
    const ex = shop.log.at(-1);
    assert.equal(res.status, expected, `${ex.method} ${ex.path}: expected ${expected}, got ${res.status} ${res.text}`);
    seen.add(validateResponse(ex).operation);
  }
  const bad = violations(shop.log.slice(first));
  assert.deepEqual(bad, [], `contract violations:\n${bad.join('\n')}`);
  return seen;
}

suite(import.meta.url, 'contract', (test) => {
  for (const name of Object.keys(TOURS)) {
    test(`${name}: every documented response conforms to openapi.yaml`, withShop((shop) => runTour(shop, name)));
  }

  test('setup requests made by the tours also conform (no undocumented statuses)', withShop(async (shop) => {
    for (const name of Object.keys(TOURS)) await runTour(shop, name);
    const bad = violations(shop.log);
    assert.deepEqual(bad, []);
  }));

  test('the tours cover 100% of documented (operation, status) pairs', async () => {
    const covered = new Set();
    for (const name of Object.keys(TOURS)) {
      const shop = await startShop();
      try {
        for (const op of await runTour(shop, name)) covered.add(op);
      } finally { await shop.close(); }
    }
    const missing = documented.filter((d) => !covered.has(d));
    assert.deepEqual(missing, [], `documented but never exercised: ${missing.join(', ')}`);
  });

  test('unknown routes return the standard Error shape', withShop(async ({ api, log }) => {
    const r = await api.anon.get('/v2/nothing');
    assert.equal(r.status, 404);
    assert.deepEqual(violations(log), []);
  }));
});
