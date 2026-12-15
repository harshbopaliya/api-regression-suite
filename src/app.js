import { createHash } from 'node:crypto';
import express from 'express';
import { bugsFor, resolveTarget } from './builds.js';
import { computeTotals, MAX_QTY } from './pricing.js';
import { USERS, seedCoupons, seedProducts } from './seed.js';

class ApiError extends Error {
  constructor(status, code, message, details) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

const systemClock = { now: () => Date.now() };

/** Fake payment provider. The await is a real async boundary, so concurrent checkouts interleave. */
export function fakePayments() {
  let n = 0;
  return {
    calls: 0,
    async charge({ amount_cents, token }) {
      this.calls++;
      await new Promise((resolve) => setImmediate(resolve));
      if (token === 'tok_declined') return { ok: false };
      return { ok: true, id: `ch_${++n}`, amount_cents };
    },
  };
}

function freshStore() {
  return {
    users: new Map(USERS.map((u) => [u.token, { ...u }])),
    products: new Map(seedProducts().map((p) => [p.id, p])),
    coupons: new Map(seedCoupons().map((c) => [c.code, c])),
    carts: new Map(),
    orders: new Map(),
    idempotency: new Map(),
    seq: { cart: 0, order: 0 },
  };
}

const ah = (fn) => (req, res, next) => Promise.resolve(fn(req, res)).catch(next);

function stableStringify(v) {
  if (Array.isArray(v)) return `[${v.map(stableStringify).join(',')}]`;
  if (v && typeof v === 'object') {
    return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${stableStringify(v[k])}`).join(',')}}`;
  }
  return JSON.stringify(v);
}

// ---------- validation (hand-written on purpose: the tests validate with the OpenAPI spec, the
// server must not share that code or the contract tests would be checking the spec against itself)

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function check(problems) {
  const list = problems.filter(Boolean);
  if (list.length) throw new ApiError(400, 'validation_error', 'request is invalid', list);
}

function onlyKeys(body, allowed) {
  return Object.keys(body)
    .filter((k) => !allowed.includes(k))
    .map((k) => `unknown field: ${k}`);
}

function nonEmptyString(v, max = 200) {
  return typeof v === 'string' && v.trim().length > 0 && v.length <= max;
}

export function createApp({ target, clock = systemClock, payments = fakePayments() } = {}) {
  target = resolveTarget(target);
  const bug = bugsFor(target);
  const store = freshStore();
  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '32kb' }));

  const quantityOk = (q) =>
    Number.isInteger(q) && q >= 1 && (bug('qty-off-by-one') ? q < MAX_QTY : q <= MAX_QTY);

  // ---------- auth
  function auth(req, _res, next) {
    const m = /^Bearer (\S+)$/.exec(req.get('authorization') || '');
    const user = m && store.users.get(m[1]);
    if (!user) return next(new ApiError(401, 'unauthorized', 'missing or invalid bearer token'));
    req.user = user;
    next();
  }

  // ---------- helpers
  function parsePaging(query) {
    const out = { limit: 20, offset: 0 };
    const problems = [];
    for (const [name, min, max] of [['limit', 1, 50], ['offset', 0, Number.MAX_SAFE_INTEGER]]) {
      if (query[name] === undefined) continue;
      const raw = String(query[name]);
      const n = /^\d{1,9}$/.test(raw) ? Number(raw) : NaN;
      if (!(n >= min && n <= max)) problems.push(`${name} must be an integer in [${min}, ${max}]`);
      else out[name] = n;
    }
    check(problems);
    return out;
  }

  function paginate(all, { limit, offset }) {
    const total = all.length;
    const end = bug('pagination-drop-last')
      ? Math.min(offset + limit, total - 1)
      : Math.min(offset + limit, total);
    return {
      items: all.slice(offset, Math.max(offset, end)),
      total,
      limit,
      offset,
      next_offset: offset + limit < total ? offset + limit : null,
    };
  }

  function getProduct(id) {
    const p = store.products.get(id);
    if (!p) throw new ApiError(404, 'product_not_found', `no product ${id}`);
    return p;
  }

  function loadCart(req) {
    const cart = store.carts.get(req.params.cartId);
    const visible = cart && (cart.owner === req.user.id || bug('bola-cart'));
    // 404, not 403: don't reveal that someone else's cart exists.
    if (!visible) throw new ApiError(404, 'cart_not_found', 'cart not found');
    return cart;
  }

  function assertOpen(cart) {
    if (cart.status !== 'open') throw new ApiError(409, 'cart_closed', `cart is ${cart.status}`);
  }

  function pricedLines(cart, { useAddTimePrice = false } = {}) {
    return [...cart.lines.values()].map((l) => {
      const p = store.products.get(l.product_id);
      const unit = useAddTimePrice ? l.price_at_add : p.price_cents;
      return { product_id: p.id, name: p.name, quantity: l.quantity, unit_price_cents: unit };
    });
  }

  function couponsOf(cart) {
    return cart.coupons.map((code) => store.coupons.get(code));
  }

  function renderLines(lines) {
    return lines.map((l) => {
      const total = l.quantity * l.unit_price_cents;
      return bug('contract-rename')
        ? { ...l, line_total: total }
        : { ...l, line_total_cents: total };
    });
  }

  function renderCart(cart) {
    const lines = pricedLines(cart);
    return {
      id: cart.id,
      status: cart.status === 'checked_out' ? 'checked_out' : 'open',
      lines: renderLines(lines),
      coupon_code: cart.coupons[0] ?? null,
      totals: computeTotals(lines, couponsOf(cart), bug),
    };
  }

  function couponExpired(coupon) {
    if (coupon.expires_at === null) return false;
    const now = clock.now();
    // Valid while now < expires_at (the expiry instant itself is expired).
    return bug('coupon-expiry-inclusive') ? now > coupon.expires_at : now >= coupon.expires_at;
  }

  // ---------- products (public)
  app.get('/v1/products', (req, res) => {
    const all = [...store.products.values()].sort((a, b) => a.id.localeCompare(b.id));
    res.json(paginate(all, parsePaging(req.query)));
  });

  app.get('/v1/products/:productId', (req, res) => {
    res.json(getProduct(req.params.productId));
  });

  // ---------- carts
  app.post('/v1/carts', auth, (req, res) => {
    const id = `cart_${String(++store.seq.cart).padStart(4, '0')}`;
    const cart = { id, owner: req.user.id, status: 'open', lines: new Map(), coupons: [] };
    store.carts.set(id, cart);
    res.status(201).json(renderCart(cart));
  });

  app.get('/v1/carts/:cartId', auth, (req, res) => {
    res.json(renderCart(loadCart(req)));
  });

  app.post('/v1/carts/:cartId/items', auth, (req, res) => {
    let productId, quantity;
    if (bug('500-on-bad-input')) {
      // REGRESSION: validation block deleted in a refactor.
      productId = req.body.product_id.trim();
      quantity = req.body.quantity;
    } else {
      const body = req.body;
      check([isPlainObject(body) ? null : 'body must be a JSON object']);
      check([
        ...onlyKeys(body, ['product_id', 'quantity']),
        nonEmptyString(body.product_id, 64) ? null : 'product_id must be a non-empty string',
        Number.isInteger(body.quantity) ? null : 'quantity must be an integer',
      ]);
      productId = body.product_id;
      quantity = body.quantity;
    }
    check([quantityOk(quantity) ? null : `quantity must be between 1 and ${MAX_QTY}`]);
    const cart = loadCart(req);
    assertOpen(cart);
    const product = getProduct(productId);
    const existing = cart.lines.get(productId);
    const newQty = (existing?.quantity ?? 0) + quantity;
    if (!quantityOk(newQty)) {
      throw new ApiError(409, 'quantity_limit_exceeded', `a line can hold at most ${MAX_QTY}`);
    }
    if (product.stock < newQty) throw new ApiError(409, 'insufficient_stock', `only ${product.stock} in stock`);
    cart.lines.set(productId, {
      product_id: productId,
      quantity: newQty,
      price_at_add: existing?.price_at_add ?? product.price_cents,
    });
    res.status(201).json(renderCart(cart));
  });

  app.patch('/v1/carts/:cartId/items/:productId', auth, (req, res) => {
    const body = req.body;
    check([isPlainObject(body) ? null : 'body must be a JSON object']);
    check([
      ...onlyKeys(body, ['quantity']),
      quantityOk(body.quantity) ? null : `quantity must be an integer between 1 and ${MAX_QTY}`,
    ]);
    const cart = loadCart(req);
    assertOpen(cart);
    const line = cart.lines.get(req.params.productId);
    if (!line) throw new ApiError(404, 'line_not_found', 'product is not in the cart');
    const product = getProduct(req.params.productId);
    if (product.stock < body.quantity) throw new ApiError(409, 'insufficient_stock', `only ${product.stock} in stock`);
    line.quantity = body.quantity;
    res.json(renderCart(cart));
  });

  app.delete('/v1/carts/:cartId/items/:productId', auth, (req, res) => {
    const cart = loadCart(req);
    assertOpen(cart);
    if (!cart.lines.delete(req.params.productId)) {
      throw new ApiError(404, 'line_not_found', 'product is not in the cart');
    }
    res.json(renderCart(cart));
  });

  app.put('/v1/carts/:cartId/coupon', auth, (req, res) => {
    const body = req.body;
    check([isPlainObject(body) ? null : 'body must be a JSON object']);
    check([...onlyKeys(body, ['code']), nonEmptyString(body.code, 32) ? null : 'code must be a string of 1-32 chars']);
    const cart = loadCart(req);
    assertOpen(cart);
    const coupon = store.coupons.get(body.code.trim().toUpperCase());
    if (!coupon) throw new ApiError(404, 'coupon_not_found', 'unknown coupon');
    if (couponExpired(coupon)) throw new ApiError(422, 'coupon_expired', 'coupon has expired');
    if (cart.coupons.length > 0 && !bug('coupon-stacks')) {
      throw new ApiError(409, 'coupon_already_applied', 'cart already has a coupon');
    }
    const subtotal = pricedLines(cart).reduce((s, l) => s + l.quantity * l.unit_price_cents, 0);
    if (subtotal < coupon.min_subtotal_cents) {
      throw new ApiError(422, 'coupon_min_subtotal', `requires a subtotal of ${coupon.min_subtotal_cents} cents`);
    }
    cart.coupons.push(coupon.code);
    res.json(renderCart(cart));
  });

  app.delete('/v1/carts/:cartId/coupon', auth, (req, res) => {
    const cart = loadCart(req);
    assertOpen(cart);
    if (cart.coupons.length === 0) throw new ApiError(404, 'coupon_not_applied', 'no coupon on this cart');
    cart.coupons = [];
    res.json(renderCart(cart));
  });

  // ---------- checkout
  function validateCheckout(req) {
    const key = req.get('idempotency-key');
    check([key && key.length <= 255 ? null : 'Idempotency-Key header is required (1-255 chars)']);
    const body = req.body;
    check([isPlainObject(body) ? null : 'body must be a JSON object']);
    const a = body.shipping_address;
    check([
      ...onlyKeys(body, ['shipping_address', 'payment_token']),
      nonEmptyString(body.payment_token) ? null : 'payment_token is required',
      isPlainObject(a) ? null : 'shipping_address must be an object',
    ]);
    check([
      ...onlyKeys(a, ['line1', 'city', 'postal_code', 'country']),
      nonEmptyString(a.line1) ? null : 'shipping_address.line1 is required',
      nonEmptyString(a.city, 100) ? null : 'shipping_address.city is required',
      nonEmptyString(a.postal_code, 20) ? null : 'shipping_address.postal_code is required',
      a.country === 'US' ? null : 'shipping_address.country must be "US"',
    ]);
    return key;
  }

  async function placeOrder(req, cart, idemKey, hash) {
    assertOpen(cart);
    if (cart.lines.size === 0) throw new ApiError(422, 'cart_empty', 'cart has no items');
    for (const c of couponsOf(cart)) {
      if (couponExpired(c)) throw new ApiError(422, 'coupon_expired', `coupon ${c.code} has expired`);
    }
    const lines = pricedLines(cart, { useAddTimePrice: bug('stale-price') });
    for (const l of lines) {
      if (store.products.get(l.product_id).stock < l.quantity) {
        throw new ApiError(409, 'insufficient_stock', `not enough stock for ${l.product_id}`);
      }
    }
    const totals = computeTotals(lines, couponsOf(cart), bug);

    // Claim: mark the key in progress, lock the cart and reserve stock, all synchronously in the
    // same tick as the checks above, so no other request can interleave between check and act.
    const decremented = [];
    const claim = () => {
      store.idempotency.set(idemKey, { state: 'in_progress', hash });
      cart.status = 'checking_out';
      if (!bug('inventory-not-decremented')) {
        for (const l of lines) {
          store.products.get(l.product_id).stock -= l.quantity;
          decremented.push(l);
        }
      }
    };
    const race = bug('idempotency-race');
    if (!race) claim();
    const charge = await payments.charge({ amount_cents: totals.total_cents, token: req.body.payment_token });
    if (race) claim(); // REGRESSION: state written after the await; concurrent requests all passed the checks

    if (!charge.ok) {
      for (const l of decremented) store.products.get(l.product_id).stock += l.quantity;
      cart.status = 'open';
      throw new ApiError(402, 'payment_declined', 'the payment was declined');
    }
    const id = `ord_${String(++store.seq.order).padStart(4, '0')}`;
    const order = {
      id,
      cart_id: cart.id,
      status: 'paid',
      lines: renderLines(lines),
      coupon_code: cart.coupons[0] ?? null,
      totals,
      shipping_address: { ...req.body.shipping_address },
      created_at: new Date(clock.now()).toISOString(),
    };
    store.orders.set(id, { owner: req.user.id, order });
    cart.status = 'checked_out';
    return order;
  }

  app.post('/v1/carts/:cartId/checkout', auth, ah(async (req, res) => {
    const key = validateCheckout(req);
    const cart = loadCart(req);
    const idemKey = `${req.user.id}:${key}`; // keys are scoped per user
    const hash = createHash('sha256').update(stableStringify({ cart: cart.id, body: req.body })).digest('hex');

    const prior = bug('idempotency-ignored') ? undefined : store.idempotency.get(idemKey);
    if (prior) {
      if (prior.hash !== hash) {
        throw new ApiError(422, 'idempotency_key_reused', 'Idempotency-Key was used with a different request');
      }
      if (prior.state === 'in_progress') {
        res.set('Retry-After', '1');
        throw new ApiError(409, 'request_in_progress', 'a request with this Idempotency-Key is in progress');
      }
      res.set('Idempotent-Replayed', 'true');
      return res.status(prior.status).json(prior.body);
    }

    try {
      const order = await placeOrder(req, cart, idemKey, hash);
      store.idempotency.set(idemKey, { state: 'done', hash, status: 201, body: order });
      res.status(201).json(order);
    } catch (err) {
      if (err instanceof ApiError && err.status === 402) {
        // A decline is final: replay it for the same key.
        store.idempotency.set(idemKey, { state: 'done', hash, status: 402, body: errorBody(err) });
      } else if (store.idempotency.get(idemKey)?.state === 'in_progress') {
        store.idempotency.delete(idemKey); // not final: let the client retry with the same key
      }
      throw err;
    }
  }));

  // ---------- orders
  app.get('/v1/orders', auth, (req, res) => {
    const mine = [...store.orders.values()].filter((o) => o.owner === req.user.id).map((o) => o.order);
    res.json(paginate(mine, parsePaging(req.query)));
  });

  app.get('/v1/orders/:orderId', auth, (req, res) => {
    const rec = store.orders.get(req.params.orderId);
    if (!rec || rec.owner !== req.user.id) throw new ApiError(404, 'order_not_found', 'order not found');
    res.json(rec.order);
  });

  // ---------- admin
  app.patch('/v1/admin/products/:productId', auth, (req, res) => {
    if (req.user.role !== 'admin') throw new ApiError(403, 'forbidden', 'admin only');
    const body = req.body;
    check([isPlainObject(body) && Object.keys(body).length > 0 ? null : 'body must be a non-empty JSON object']);
    check([
      ...onlyKeys(body, ['price_cents', 'stock']),
      body.price_cents === undefined || (Number.isInteger(body.price_cents) && body.price_cents >= 1)
        ? null : 'price_cents must be a positive integer',
      body.stock === undefined || (Number.isInteger(body.stock) && body.stock >= 0)
        ? null : 'stock must be a non-negative integer',
    ]);
    const p = getProduct(req.params.productId);
    if (body.price_cents !== undefined) p.price_cents = body.price_cents;
    if (body.stock !== undefined) p.stock = body.stock;
    res.json(p);
  });

  // ---------- errors
  app.use((_req, _res, next) => next(new ApiError(404, 'route_not_found', 'no such route')));

  function errorBody(err) {
    const error = { code: err.code, message: err.message };
    if (err.details) error.details = err.details;
    return { error };
  }

  app.use((err, _req, res, _next) => {
    if (err.type === 'entity.parse.failed') err = new ApiError(400, 'invalid_json', 'body is not valid JSON');
    if (!(err instanceof ApiError)) err = new ApiError(500, 'internal_error', 'internal server error');
    res.status(err.status).json(errorBody(err));
  });

  return { app, store, target, payments };
}
