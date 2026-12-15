// Cart: add / update / remove, quantity boundary values, stock, input validation, closed carts.
import assert from 'node:assert/strict';
import { cartWith, checkout, suite, withShop } from './helpers/harness.js';

const add = (user, cartId, body) => user.post(`/v1/carts/${cartId}/items`, body);

suite(import.meta.url, 'cart', (test) => {
  test('a new cart is empty, open and has zero totals', withShop(async ({ alice }) => {
    const r = await alice.post('/v1/carts');
    assert.equal(r.status, 201);
    assert.equal(r.body.status, 'open');
    assert.deepEqual(r.body.lines, []);
    assert.equal(r.body.coupon_code, null);
    assert.deepEqual(Object.values(r.body.totals), [0, 0, 0, 0, 0]);
  }));

  test('adding an item creates a line priced from the catalogue', withShop(async ({ alice }) => {
    const c = await cartWith(alice);
    const r = await add(alice, c.id, { product_id: 'p002', quantity: 3 });
    assert.equal(r.status, 201);
    assert.deepEqual(r.body.lines, [
      { product_id: 'p002', name: 'USB-C Cable', quantity: 3, unit_price_cents: 1299, line_total_cents: 3897 },
    ]);
    assert.equal(r.body.totals.subtotal_cents, 3897);
  }));

  test('adding the same product again sums the quantity on one line', withShop(async ({ alice }) => {
    const c = await cartWith(alice, [['p003', 2]]);
    const r = await add(alice, c.id, { product_id: 'p003', quantity: 5 });
    assert.equal(r.body.lines.length, 1);
    assert.equal(r.body.lines[0].quantity, 7);
  }));

  // Boundary values for quantity: valid partition [1, 10]
  for (const [q, status] of [[1, 201], [10, 201], [0, 400], [11, 400], [-1, 400]]) {
    test(`add quantity ${q} -> ${status}`, withShop(async ({ alice }) => {
      const c = await cartWith(alice);
      const r = await add(alice, c.id, { product_id: 'p001', quantity: q });
      assert.equal(r.status, status, r.text);
      if (status === 201) assert.equal(r.body.lines[0].quantity, q);
      else assert.equal(r.body.error.code, 'validation_error');
    }));
  }

  test('non-integer quantities (1.5, "2", null, true) are 400, not coerced', withShop(async ({ alice }) => {
    const c = await cartWith(alice);
    for (const q of [1.5, '2', null, true]) {
      const r = await add(alice, c.id, { product_id: 'p001', quantity: q });
      assert.equal(r.status, 400, `quantity=${JSON.stringify(q)}`);
    }
    assert.deepEqual((await alice.get(`/v1/carts/${c.id}`)).body.lines, []);
  }));

  test('summed line quantity: 6+4 = 10 is allowed, 6+5 = 11 is 409 quantity_limit_exceeded', withShop(async ({ alice }) => {
    const c = await cartWith(alice, [['p001', 6]]);
    const over = await add(alice, c.id, { product_id: 'p001', quantity: 5 });
    assert.equal(over.status, 409);
    assert.equal(over.body.error.code, 'quantity_limit_exceeded');
    const ok = await add(alice, c.id, { product_id: 'p001', quantity: 4 });
    assert.equal(ok.status, 201);
    assert.equal(ok.body.lines[0].quantity, 10);
  }));

  for (const [q, status] of [[1, 200], [10, 200], [0, 400], [11, 400]]) {
    test(`update quantity to ${q} -> ${status}`, withShop(async ({ alice }) => {
      const c = await cartWith(alice, [['p001', 2]]);
      const r = await alice.patch(`/v1/carts/${c.id}/items/p001`, { quantity: q });
      assert.equal(r.status, status, r.text);
      const lines = (await alice.get(`/v1/carts/${c.id}`)).body.lines;
      assert.equal(lines[0].quantity, status === 200 ? q : 2);
    }));
  }

  test('updating a product that is not in the cart is 404 line_not_found', withShop(async ({ alice }) => {
    const c = await cartWith(alice, [['p001', 1]]);
    const r = await alice.patch(`/v1/carts/${c.id}/items/p002`, { quantity: 1 });
    assert.equal(r.status, 404);
    assert.equal(r.body.error.code, 'line_not_found');
  }));

  test('removing a line recomputes totals; removing it twice is 404', withShop(async ({ alice }) => {
    const c = await cartWith(alice, [['p001', 1], ['p002', 1]]);
    const r = await alice.delete(`/v1/carts/${c.id}/items/p001`);
    assert.equal(r.status, 200);
    assert.deepEqual(r.body.lines.map((l) => l.product_id), ['p002']);
    assert.equal(r.body.totals.subtotal_cents, 1299);
    assert.equal((await alice.delete(`/v1/carts/${c.id}/items/p001`)).status, 404);
  }));

  test('stock boundary: the only unit of p004 can be added, a second cannot', withShop(async ({ alice }) => {
    const c = await cartWith(alice);
    assert.equal((await add(alice, c.id, { product_id: 'p004', quantity: 2 })).status, 409);
    assert.equal((await add(alice, c.id, { product_id: 'p004', quantity: 1 })).status, 201);
    const again = await add(alice, c.id, { product_id: 'p004', quantity: 1 });
    assert.equal(again.status, 409);
    assert.equal(again.body.error.code, 'insufficient_stock');
  }));

  test('a sold-out product (stock 0) cannot be added', withShop(async ({ alice }) => {
    const c = await cartWith(alice);
    const r = await add(alice, c.id, { product_id: 'p005', quantity: 1 });
    assert.equal(r.status, 409);
    assert.equal(r.body.error.code, 'insufficient_stock');
  }));

  test('updating above available stock is 409 and leaves the line unchanged', withShop(async ({ alice }) => {
    const c = await cartWith(alice, [['p004', 1]]);
    assert.equal((await alice.patch(`/v1/carts/${c.id}/items/p004`, { quantity: 2 })).status, 409);
    assert.equal((await alice.get(`/v1/carts/${c.id}`)).body.lines[0].quantity, 1);
  }));

  test('an unknown product is 404 product_not_found', withShop(async ({ alice }) => {
    const c = await cartWith(alice);
    const r = await add(alice, c.id, { product_id: 'p999', quantity: 1 });
    assert.equal(r.status, 404);
    assert.equal(r.body.error.code, 'product_not_found');
  }));

  // Negative input: every malformed request is a 4xx with the error envelope, never a 5xx.
  const BAD_BODIES = [
    ['missing product_id', { quantity: 1 }],
    ['missing quantity', { product_id: 'p001' }],
    ['numeric product_id', { product_id: 1, quantity: 1 }],
    ['empty product_id', { product_id: '', quantity: 1 }],
    ['unknown field', { product_id: 'p001', quantity: 1, price_cents: 1 }],
    ['array body', [{ product_id: 'p001', quantity: 1 }]],
    ['empty object', {}],
  ];
  for (const [label, body] of BAD_BODIES) {
    test(`add item with ${label} -> 400 validation_error`, withShop(async ({ alice }) => {
      const c = await cartWith(alice);
      const r = await add(alice, c.id, body);
      assert.equal(r.status, 400, r.text);
      assert.equal(r.body.error.code, 'validation_error');
      assert.ok(Array.isArray(r.body.error.details) && r.body.error.details.length > 0);
    }));
  }

  test('malformed JSON -> 400 invalid_json', withShop(async ({ alice }) => {
    const c = await cartWith(alice);
    const r = await alice.raw('POST', `/v1/carts/${c.id}/items`, '{"product_id":');
    assert.equal(r.status, 400);
    assert.equal(r.body.error.code, 'invalid_json');
  }));

  test('a checked-out cart rejects every modification with 409 cart_closed', withShop(async ({ alice }) => {
    const c = await cartWith(alice, [['p001', 1]]);
    assert.equal((await checkout(alice, c.id, 'k')).status, 201);
    const attempts = [
      await add(alice, c.id, { product_id: 'p002', quantity: 1 }),
      await alice.patch(`/v1/carts/${c.id}/items/p001`, { quantity: 2 }),
      await alice.delete(`/v1/carts/${c.id}/items/p001`),
      await alice.put(`/v1/carts/${c.id}/coupon`, { code: 'SAVE10' }),
    ];
    assert.deepEqual(attempts.map((r) => r.status), [409, 409, 409, 409]);
    assert.ok(attempts.every((r) => r.body.error.code === 'cart_closed'));
    assert.equal((await alice.get(`/v1/carts/${c.id}`)).body.status, 'checked_out');
  }));
});
