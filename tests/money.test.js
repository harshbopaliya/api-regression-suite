// Money: integer cents everywhere, half-up tax rounding, tax after discount, shipping threshold.
// Expected values are hand-computed literals ("golden" numbers), not re-derived from the server's
// own pricing code, so a bug in pricing.js cannot hide by being copied into the test.
import assert from 'node:assert/strict';
import { cartWith, checkout, suite, withShop } from './helpers/harness.js';

const totalsOf = async (user, cartId) => (await user.get(`/v1/carts/${cartId}`)).body.totals;

function assertConsistent(t, label = '') {
  for (const [k, v] of Object.entries(t)) assert.ok(Number.isInteger(v) && v >= 0, `${label} ${k}=${v} is not integer cents`);
  assert.equal(t.total_cents, t.subtotal_cents - t.discount_cents + t.tax_cents + t.shipping_cents, `${label} total`);
}

suite(import.meta.url, 'money', (test) => {
  // Tax = 8.25%, rounded half-up to the cent. Price set via the admin API, quantity 1.
  const TAX_CASES = [
    [1, 0], // 0.0825
    [6, 0], // 0.495
    [7, 1], // 0.5775
    [200, 17], // 16.5 exactly -> half-up
    [999, 82], // 82.4175
    [1000, 83], // 82.5 exactly -> half-up
    [1001, 83], // 82.5825
    [1212, 100], // 99.99
  ];
  for (const [price, tax] of TAX_CASES) {
    test(`tax on ${price} cents is ${tax} (8.25%, half-up)`, withShop(async ({ alice, admin }) => {
      await admin.patch('/v1/admin/products/p003', { price_cents: price });
      const c = await cartWith(alice, [['p003', 1]]);
      const t = await totalsOf(alice, c.id);
      assert.equal(t.tax_cents, tax);
      assertConsistent(t);
    }));
  }

  test('every product at quantities 1, 3 and 7 yields integer, self-consistent totals', withShop(async ({ alice, api }) => {
    const products = (await api.anon.get('/v1/products?limit=50')).body.items.filter((p) => p.stock >= 7);
    for (const p of products) {
      for (const q of [1, 3, 7]) {
        const c = await cartWith(alice, [[p.id, q]]);
        assertConsistent(await totalsOf(alice, c.id), `${p.id}x${q}`);
      }
    }
  }));

  test('golden cart: Odd-Cent Gizmo (1001) x1 totals 1683', withShop(async ({ alice }) => {
    const c = await cartWith(alice, [['p007', 1]]);
    assert.deepEqual(await totalsOf(alice, c.id), {
      subtotal_cents: 1001, discount_cents: 0, tax_cents: 83, shipping_cents: 599, total_cents: 1683,
    });
  }));

  test('tax is charged on the discounted amount (8999 - 899 = 8100 -> tax 668)', withShop(async ({ alice }) => {
    const c = await cartWith(alice, [['p001', 1]]);
    await alice.put(`/v1/carts/${c.id}/coupon`, { code: 'SAVE10' });
    assert.deepEqual(await totalsOf(alice, c.id), {
      subtotal_cents: 8999, discount_cents: 899, tax_cents: 668, shipping_cents: 0, total_cents: 8768,
    });
  }));

  test('fixed coupon: tax on 1299*2 - 500 = 2098 is 173', withShop(async ({ alice }) => {
    const c = await cartWith(alice, [['p002', 2]]);
    await alice.put(`/v1/carts/${c.id}/coupon`, { code: 'FIVEOFF' });
    assert.deepEqual(await totalsOf(alice, c.id), {
      subtotal_cents: 2598, discount_cents: 500, tax_cents: 173, shipping_cents: 599, total_cents: 2870,
    });
  }));

  // Free shipping from 5000 cents (after discount).
  for (const [price, shipping, total] of [[4999, 599, 6010], [5000, 0, 5413]]) {
    test(`shipping edge: subtotal ${price} -> shipping ${shipping}, total ${total}`, withShop(async ({ alice, admin }) => {
      await admin.patch('/v1/admin/products/p003', { price_cents: price });
      const c = await cartWith(alice, [['p003', 1]]);
      const t = await totalsOf(alice, c.id);
      assert.deepEqual([t.shipping_cents, t.total_cents], [shipping, total]);
    }));
  }

  test('free-shipping threshold uses the discounted subtotal (5500 - 550 = 4950 pays shipping)', withShop(async ({ alice, admin }) => {
    await admin.patch('/v1/admin/products/p003', { price_cents: 5500 });
    const c = await cartWith(alice, [['p003', 1]]);
    await alice.put(`/v1/carts/${c.id}/coupon`, { code: 'SAVE10' });
    assert.deepEqual(await totalsOf(alice, c.id), {
      subtotal_cents: 5500, discount_cents: 550, tax_cents: 408, shipping_cents: 599, total_cents: 5957,
    });
  }));

  test('the order charges exactly what the cart showed (3 x 1001 with SAVE10 = 3525)', withShop(async ({ alice, payments }) => {
    const c = await cartWith(alice, [['p007', 3]]);
    await alice.put(`/v1/carts/${c.id}/coupon`, { code: 'SAVE10' });
    const cartTotals = await totalsOf(alice, c.id);
    const o = await checkout(alice, c.id, 'k1');
    assert.equal(o.status, 201);
    assert.deepEqual(o.body.totals, cartTotals);
    assert.deepEqual(o.body.totals, {
      subtotal_cents: 3003, discount_cents: 300, tax_cents: 223, shipping_cents: 599, total_cents: 3525,
    });
    assert.equal(payments.calls, 1);
  }));
});
