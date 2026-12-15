// Test harness. Determinism rules enforced here:
//   * every test gets its OWN server (random port) with freshly seeded in-memory state
//   * time comes from an injected fake clock (no Date.now, no sleeps)
//   * test order inside a file can be shuffled (TEST_SEED) and tests can run concurrently
//     (TEST_CONCURRENCY); neither may change the outcome.
import { once } from 'node:events';
import { basename } from 'node:path';
import { describe, it } from 'node:test';
import { createApp } from '../../src/app.js';
import { DEFAULT_NOW } from '../../src/seed.js';

export const ADDRESS = Object.freeze({ line1: '1 Main St', city: 'Springfield', postal_code: '12345', country: 'US' });
export const TOKENS = { alice: 'tok_alice', bob: 'tok_bob', admin: 'tok_admin' };

export function fakeClock(start = DEFAULT_NOW) {
  let now = start;
  return {
    now: () => now,
    set: (isoOrMs) => { now = typeof isoOrMs === 'number' ? isoOrMs : Date.parse(isoOrMs); },
    advance: (ms) => { now += ms; },
  };
}

function client(base, log) {
  async function request(method, path, { token, body, headers = {}, raw } = {}) {
    const h = { ...headers };
    if (token) h.authorization = `Bearer ${token}`;
    let payload;
    if (raw !== undefined) {
      payload = raw;
      h['content-type'] = 'application/json';
    } else if (body !== undefined) {
      payload = JSON.stringify(body);
      h['content-type'] = 'application/json';
    }
    const res = await fetch(base + path, { method, headers: h, body: payload });
    const text = await res.text();
    let json;
    try { json = text ? JSON.parse(text) : undefined; } catch { json = undefined; }
    const out = { status: res.status, headers: res.headers, body: json, text };
    log.push({ method, path, status: res.status, body: json, contentType: res.headers.get('content-type') });
    return out;
  }
  const as = (who) => {
    const token = TOKENS[who] ?? who;
    const call = (method) => (path, body, headers) => request(method, path, { token, body, headers });
    return {
      get: call('GET'), post: call('POST'), patch: call('PATCH'), put: call('PUT'), delete: call('DELETE'),
      raw: (method, path, raw, headers) => request(method, path, { token, raw, headers }),
    };
  };
  return { request, as, anon: as(undefined) };
}

/**
 * Fake payment provider with a barrier. hold() parks every charge until release(); this lets a
 * test prove requests really overlapped inside the server instead of hoping a timer is long enough.
 */
export function gatedPayments() {
  let n = 0;
  let held = false;
  const parked = [];
  const listeners = new Set();
  return {
    calls: 0,
    get waiting() { return parked.length; },
    hold() { held = true; },
    release() { held = false; parked.splice(0).forEach((go) => go()); },
    onArrive(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    async charge({ amount_cents, token }) {
      this.calls++;
      if (held) {
        const p = new Promise((resolve) => parked.push(resolve));
        listeners.forEach((fn) => fn());
        await p;
      } else {
        await new Promise((resolve) => setImmediate(resolve));
      }
      if (token === 'tok_declined') return { ok: false };
      return { ok: true, id: `ch_${++n}`, amount_cents };
    },
  };
}

/**
 * Fire n requests at once and keep them overlapped: payments are held until every request has
 * either reached the payment call (and is parked there) or already got its response. Only then
 * are the parked charges released. Deterministic: no sleeps, no timing assumptions.
 */
export async function overlapped(shop, fns) {
  const { payments } = shop;
  payments.hold();
  let answered = 0;
  const maybeRelease = () => { if (answered + payments.waiting >= fns.length) payments.release(); };
  const off = payments.onArrive(maybeRelease);
  try {
    return await Promise.all(fns.map((fn) => fn().then((r) => { answered++; maybeRelease(); return r; })));
  } finally {
    off();
    payments.release();
  }
}

export async function startShop({ now = DEFAULT_NOW, target = process.env.TARGET } = {}) {
  const clock = fakeClock(now);
  const payments = gatedPayments();
  const { app } = createApp({ target, clock, payments });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  const log = [];
  const api = client(base, log);
  return {
    api, clock, payments, log,
    alice: api.as('alice'), bob: api.as('bob'), admin: api.as('admin'),
    async close() {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

/** Wrap a test body so it gets a fresh shop and always closes it. */
export function withShop(fn, opts) {
  return async () => {
    const shop = await startShop(opts);
    try { await fn(shop); } finally { await shop.close(); }
  };
}

// ---------- common flows

export async function cartWith(user, items = []) {
  const c = await user.post('/v1/carts');
  if (c.status !== 201) throw new Error(`create cart: ${c.status} ${c.text}`);
  let cart = c.body;
  for (const [product_id, quantity] of items) {
    const r = await user.post(`/v1/carts/${cart.id}/items`, { product_id, quantity });
    if (r.status !== 201) throw new Error(`add ${product_id}x${quantity}: ${r.status} ${r.text}`);
    cart = r.body;
  }
  return cart;
}

export function checkout(user, cartId, key, body = {}) {
  return user.post(
    `/v1/carts/${cartId}/checkout`,
    { shipping_address: ADDRESS, payment_token: 'tok_visa', ...body },
    key === null ? {} : { 'idempotency-key': key },
  );
}

// ---------- shuffled / concurrent registration

function seededRandom(seedText) {
  let h = 2166136261;
  for (const ch of seedText) h = Math.imul(h ^ ch.charCodeAt(0), 16777619);
  return () => { // mulberry32
    h = (h + 0x6d2b79f5) | 0;
    let t = Math.imul(h ^ (h >>> 15), 1 | h);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * suite(import.meta.url, 'cart', (test) => { test('name', withShop(async (shop) => {...})) })
 * The describe() block is named after the file (reporters use it to group results); the label is documentation.
 * TEST_SEED=<n>        shuffles the order of tests in each file (seed + file name)
 * TEST_CONCURRENCY=<n> runs up to n tests of a file at the same time
 */
export function suite(fileUrl, _label, register) {
  const cases = [];
  register((title, fn) => cases.push({ title, fn }));
  const seed = process.env.TEST_SEED;
  if (seed) {
    const rnd = seededRandom(`${seed}:${basename(fileUrl)}`);
    for (let i = cases.length - 1; i > 0; i--) {
      const j = Math.floor(rnd() * (i + 1));
      [cases[i], cases[j]] = [cases[j], cases[i]];
    }
  }
  const concurrency = Number(process.env.TEST_CONCURRENCY || 1);
  describe(basename(fileUrl).replace('.test.js', ''), { concurrency }, () => {
    for (const c of cases) it(c.title, c.fn);
  });
}
