// Products: lookup and offset pagination, with boundary values on limit/offset.
import assert from 'node:assert/strict';
import { suite, withShop } from './helpers/harness.js';

const ALL_IDS = Array.from({ length: 23 }, (_, i) => `p${String(i + 1).padStart(3, '0')}`);

async function walk(anon, limit) {
  const ids = [];
  let offset = 0;
  for (let pages = 0; offset !== null; pages++) {
    assert.ok(pages < 100, 'pagination never terminated');
    const r = await anon.get(`/v1/products?limit=${limit}&offset=${offset}`);
    assert.equal(r.status, 200);
    assert.equal(r.body.total, 23);
    ids.push(...r.body.items.map((p) => p.id));
    offset = r.body.next_offset;
  }
  return ids;
}

suite(import.meta.url, 'products', (test) => {
  test('GET /products/{id} returns the seeded product', withShop(async ({ api }) => {
    const r = await api.anon.get('/v1/products/p001');
    assert.equal(r.status, 200);
    assert.deepEqual(r.body, { id: 'p001', name: 'Mechanical Keyboard', price_cents: 8999, stock: 50 });
  }));

  test('GET /products/{id} for an unknown id is 404 product_not_found', withShop(async ({ api }) => {
    const r = await api.anon.get('/v1/products/p999');
    assert.equal(r.status, 404);
    assert.equal(r.body.error.code, 'product_not_found');
  }));

  test('default page is 20 items, sorted by id, with next_offset 20', withShop(async ({ api }) => {
    const r = await api.anon.get('/v1/products');
    assert.equal(r.status, 200);
    assert.deepEqual(r.body.items.map((p) => p.id), ALL_IDS.slice(0, 20));
    assert.deepEqual([r.body.total, r.body.limit, r.body.offset, r.body.next_offset], [23, 20, 0, 20]);
  }));

  test('last partial page has the final 3 items and next_offset null', withShop(async ({ api }) => {
    const r = await api.anon.get('/v1/products?offset=20');
    assert.deepEqual(r.body.items.map((p) => p.id), ['p021', 'p022', 'p023']);
    assert.equal(r.body.next_offset, null);
  }));

  for (const limit of [1, 5, 7, 22, 23, 50]) {
    test(`walking every page with limit=${limit} returns each product exactly once`, withShop(async ({ api }) => {
      assert.deepEqual(await walk(api.anon, limit), ALL_IDS);
    }));
  }

  test('offset at and beyond the end returns an empty page', withShop(async ({ api }) => {
    for (const offset of [23, 24, 1000]) {
      const r = await api.anon.get(`/v1/products?offset=${offset}`);
      assert.equal(r.status, 200);
      assert.deepEqual([r.body.items.length, r.body.next_offset], [0, null]);
    }
  }));

  test('limit boundaries: 1 and 50 accepted; 0, 51, -1, 1.5, abc rejected with 400', withShop(async ({ api }) => {
    for (const ok of [1, 50]) assert.equal((await api.anon.get(`/v1/products?limit=${ok}`)).status, 200);
    for (const bad of ['0', '51', '-1', '1.5', 'abc', '']) {
      const r = await api.anon.get(`/v1/products?limit=${bad}`);
      assert.equal(r.status, 400, `limit=${bad}`);
      assert.equal(r.body.error.code, 'validation_error');
    }
  }));

  test('offset boundaries: 0 accepted; -1 and x rejected with 400', withShop(async ({ api }) => {
    assert.equal((await api.anon.get('/v1/products?offset=0')).status, 200);
    for (const bad of ['-1', 'x']) assert.equal((await api.anon.get(`/v1/products?offset=${bad}`)).status, 400);
  }));
});
