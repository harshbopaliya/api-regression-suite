// End-to-end flows through the public API only.
import assert from 'node:assert/strict';
import { cartWith, checkout, suite, withShop } from './helpers/harness.js';

suite(import.meta.url, 'e2e', (test) => {
  test('browse -> cart -> edit -> coupon -> checkout -> order history (golden totals)', withShop(async ({ api, alice }) => {
    const page = await api.anon.get('/v1/products?limit=10');
    assert.ok(page.body.items.some((p) => p.id === 'p001'));

    const cart = await cartWith(alice, [['p001', 1], ['p002', 3], ['p007', 2]]);
    await alice.patch(`/v1/carts/${cart.id}/items/p002`, { quantity: 2 });
    await alice.delete(`/v1/carts/${cart.id}/items/p007`);
    const withCoupon = await alice.put(`/v1/carts/${cart.id}/coupon`, { code: 'SAVE10' });
    // 8999 + 2*1299 = 11597; -10% = -1159; 10438 * 8.25% = 861.135 -> 861; free shipping
    const expected = { subtotal_cents: 11597, discount_cents: 1159, tax_cents: 861, shipping_cents: 0, total_cents: 11299 };
    assert.deepEqual(withCoupon.body.totals, expected);

    const order = await checkout(alice, cart.id, 'order-1');
    assert.equal(order.status, 201);
    assert.deepEqual(order.body.totals, expected);
    assert.equal(order.body.coupon_code, 'SAVE10');

    const fetched = await alice.get(`/v1/orders/${order.body.id}`);
    assert.deepEqual(fetched.body, order.body);
    const history = await alice.get('/v1/orders');
    assert.deepEqual(history.body.items.map((o) => o.id), [order.body.id]);
    assert.equal((await api.anon.get('/v1/products/p002')).body.stock, 198);
  }));

  test('two shoppers in parallel do not see or affect each other', withShop(async ({ alice, bob }) => {
    const [a, b] = await Promise.all([cartWith(alice, [['p001', 1]]), cartWith(bob, [['p002', 2]])]);
    const [oa, ob] = await Promise.all([checkout(alice, a.id, 'k'), checkout(bob, b.id, 'k')]);
    assert.deepEqual([oa.status, ob.status], [201, 201]);
    assert.deepEqual((await alice.get('/v1/orders')).body.items.map((o) => o.id), [oa.body.id]);
    assert.deepEqual((await bob.get('/v1/orders')).body.items.map((o) => o.id), [ob.body.id]);
  }));

  test('order history paginates: 3 orders with limit 2 -> pages of 2 and 1', withShop(async ({ alice }) => {
    const ids = [];
    for (let i = 0; i < 3; i++) {
      const c = await cartWith(alice, [['p006', 1]]);
      ids.push((await checkout(alice, c.id, `k${i}`)).body.id);
    }
    const p1 = await alice.get('/v1/orders?limit=2');
    const p2 = await alice.get(`/v1/orders?limit=2&offset=${p1.body.next_offset}`);
    assert.deepEqual([...p1.body.items, ...p2.body.items].map((o) => o.id), ids);
    assert.equal(p2.body.next_offset, null);
  }));

  test('a declined card, then a good card, ends with exactly one paid order', withShop(async ({ alice, payments }) => {
    const c = await cartWith(alice, [['p003', 2]]);
    assert.equal((await checkout(alice, c.id, 'try-1', { payment_token: 'tok_declined' })).status, 402);
    const ok = await checkout(alice, c.id, 'try-2');
    assert.equal(ok.status, 201);
    assert.equal(payments.calls, 2);
    assert.equal((await alice.get('/v1/orders')).body.total, 1);
  }));
});
