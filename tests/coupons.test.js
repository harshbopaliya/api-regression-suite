// Coupons: percent/fixed discounts, minimum-subtotal edges, expiry edges on an injected clock,
// one-coupon-per-cart.
import assert from 'node:assert/strict';
import { cartWith, checkout, suite, withShop } from './helpers/harness.js';

const SAVE10_EXPIRY = Date.parse('2026-07-01T00:00:00.000Z');
const apply = (user, cartId, code) => user.put(`/v1/carts/${cartId}/coupon`, { code });

suite(import.meta.url, 'coupons', (test) => {
  test('SAVE10 takes 10% off, rounded down to the cent (8999 -> 899)', withShop(async ({ alice }) => {
    const c = await cartWith(alice, [['p001', 1]]);
    const r = await apply(alice, c.id, 'SAVE10');
    assert.equal(r.status, 200);
    assert.equal(r.body.coupon_code, 'SAVE10');
    assert.equal(r.body.totals.discount_cents, 899);
  }));

  test('coupon codes are case-insensitive', withShop(async ({ alice }) => {
    const c = await cartWith(alice, [['p001', 1]]);
    const r = await apply(alice, c.id, 'save10');
    assert.equal(r.status, 200);
    assert.equal(r.body.coupon_code, 'SAVE10');
  }));

  test('FIVEOFF takes a fixed 500 cents off', withShop(async ({ alice }) => {
    const c = await cartWith(alice, [['p001', 1]]);
    assert.equal((await apply(alice, c.id, 'FIVEOFF')).body.totals.discount_cents, 500);
  }));

  test('FIVEOFF minimum subtotal edge: 1999 -> 422, 2000 -> 200', withShop(async ({ alice, admin }) => {
    await admin.patch('/v1/admin/products/p003', { price_cents: 1999 });
    const below = await cartWith(alice, [['p003', 1]]);
    const r1 = await apply(alice, below.id, 'FIVEOFF');
    assert.equal(r1.status, 422);
    assert.equal(r1.body.error.code, 'coupon_min_subtotal');
    await admin.patch('/v1/admin/products/p003', { price_cents: 2000 });
    const at = await cartWith(alice, [['p003', 1]]);
    const r2 = await apply(alice, at.id, 'FIVEOFF');
    assert.equal(r2.status, 200);
    assert.equal(r2.body.totals.discount_cents, 500);
  }));

  test('a fixed coupon stops applying when the subtotal drops below its minimum', withShop(async ({ alice }) => {
    const c = await cartWith(alice, [['p001', 1], ['p006', 1]]);
    await apply(alice, c.id, 'FIVEOFF');
    const r = await alice.delete(`/v1/carts/${c.id}/items/p001`);
    assert.equal(r.body.totals.subtotal_cents, 199);
    assert.equal(r.body.totals.discount_cents, 0);
  }));

  // Expiry edges: valid while now < expires_at.
  for (const [label, at, status] of [
    ['1 ms before expiry', SAVE10_EXPIRY - 1, 200],
    ['exactly at expiry', SAVE10_EXPIRY, 422],
    ['1 ms after expiry', SAVE10_EXPIRY + 1, 422],
  ]) {
    test(`SAVE10 applied ${label} -> ${status}`, withShop(async ({ alice, clock }) => {
      const c = await cartWith(alice, [['p001', 1]]);
      clock.set(at);
      const r = await apply(alice, c.id, 'SAVE10');
      assert.equal(r.status, status, r.text);
      if (status === 422) assert.equal(r.body.error.code, 'coupon_expired');
    }));
  }

  test('a coupon that expires between apply and checkout is rejected at checkout', withShop(async ({ alice, clock }) => {
    const c = await cartWith(alice, [['p001', 1]]);
    clock.set(SAVE10_EXPIRY - 60_000);
    assert.equal((await apply(alice, c.id, 'SAVE10')).status, 200);
    clock.set(SAVE10_EXPIRY);
    const r = await checkout(alice, c.id, 'k1');
    assert.equal(r.status, 422);
    assert.equal(r.body.error.code, 'coupon_expired');
  }));

  test('checkout 1 ms before expiry keeps the discount', withShop(async ({ alice, clock }) => {
    const c = await cartWith(alice, [['p001', 1]]);
    await apply(alice, c.id, 'SAVE10');
    clock.set(SAVE10_EXPIRY - 1);
    const r = await checkout(alice, c.id, 'k1');
    assert.equal(r.status, 201);
    assert.equal(r.body.totals.discount_cents, 899);
  }));

  test('an already-expired coupon (SPRING25) is 422 coupon_expired', withShop(async ({ alice }) => {
    const c = await cartWith(alice, [['p001', 1]]);
    const r = await apply(alice, c.id, 'SPRING25');
    assert.equal(r.status, 422);
    assert.equal(r.body.error.code, 'coupon_expired');
  }));

  test('an unknown coupon is 404 coupon_not_found', withShop(async ({ alice }) => {
    const c = await cartWith(alice, [['p001', 1]]);
    const r = await apply(alice, c.id, 'FREESTUFF');
    assert.equal(r.status, 404);
    assert.equal(r.body.error.code, 'coupon_not_found');
  }));

  test('applying the same coupon twice is 409 and the discount is not doubled', withShop(async ({ alice }) => {
    const c = await cartWith(alice, [['p001', 1]]);
    await apply(alice, c.id, 'SAVE10');
    const again = await apply(alice, c.id, 'SAVE10');
    assert.equal(again.status, 409);
    assert.equal(again.body.error.code, 'coupon_already_applied');
    assert.equal((await alice.get(`/v1/carts/${c.id}`)).body.totals.discount_cents, 899);
  }));

  test('a second, different coupon is also 409 (one coupon per cart)', withShop(async ({ alice }) => {
    const c = await cartWith(alice, [['p001', 1]]);
    await apply(alice, c.id, 'SAVE10');
    assert.equal((await apply(alice, c.id, 'FIVEOFF')).status, 409);
    const cart = (await alice.get(`/v1/carts/${c.id}`)).body;
    assert.deepEqual([cart.coupon_code, cart.totals.discount_cents], ['SAVE10', 899]);
  }));

  test('removing the coupon restores full price; removing again is 404', withShop(async ({ alice }) => {
    const c = await cartWith(alice, [['p001', 1]]);
    await apply(alice, c.id, 'SAVE10');
    const r = await alice.delete(`/v1/carts/${c.id}/coupon`);
    assert.equal(r.status, 200);
    assert.deepEqual([r.body.coupon_code, r.body.totals.discount_cents], [null, 0]);
    assert.equal((await alice.delete(`/v1/carts/${c.id}/coupon`)).status, 404);
  }));

  test('a percent discount is recomputed when the cart changes', withShop(async ({ alice }) => {
    const c = await cartWith(alice, [['p001', 1]]);
    await apply(alice, c.id, 'SAVE10');
    const r = await alice.post(`/v1/carts/${c.id}/items`, { product_id: 'p002', quantity: 1 });
    assert.equal(r.body.totals.discount_cents, Math.floor((8999 + 1299) / 10)); // 1029
  }));
});
