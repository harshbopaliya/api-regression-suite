// Deterministic seed data. Every server instance gets its own fresh copy (no shared state).

export const USERS = [
  { id: 'u_alice', token: 'tok_alice', role: 'customer' },
  { id: 'u_bob', token: 'tok_bob', role: 'customer' },
  { id: 'u_admin', token: 'tok_admin', role: 'admin' },
];

const NAMED_PRODUCTS = [
  { id: 'p001', name: 'Mechanical Keyboard', price_cents: 8999, stock: 50 },
  { id: 'p002', name: 'USB-C Cable', price_cents: 1299, stock: 200 },
  { id: 'p003', name: 'Mouse Pad', price_cents: 999, stock: 100 },
  { id: 'p004', name: 'Last-One Widget', price_cents: 2500, stock: 1 },
  { id: 'p005', name: 'Sold-Out Gadget', price_cents: 1500, stock: 0 },
  { id: 'p006', name: 'Sticker', price_cents: 199, stock: 1000 },
  { id: 'p007', name: 'Odd-Cent Gizmo', price_cents: 1001, stock: 100 },
];

export function seedProducts() {
  const products = NAMED_PRODUCTS.map((p) => ({ ...p }));
  // p008..p023: 23 products total, so a page size of 20 leaves a short last page of 3.
  for (let i = 8; i <= 23; i++) {
    products.push({
      id: `p${String(i).padStart(3, '0')}`,
      name: `Accessory ${i}`,
      price_cents: 500 + i * 137,
      stock: 100,
    });
  }
  return products;
}

export function seedCoupons() {
  return [
    // 10% off, expires 2026-07-01T00:00:00Z (exclusive: valid while now < expires_at)
    { code: 'SAVE10', kind: 'percent', percent: 10, min_subtotal_cents: 0, expires_at: Date.parse('2026-07-01T00:00:00.000Z') },
    // $5 off orders of $20 or more, no expiry
    { code: 'FIVEOFF', kind: 'fixed', amount_cents: 500, min_subtotal_cents: 2000, expires_at: null },
    // already expired at the default test clock time
    { code: 'SPRING25', kind: 'percent', percent: 25, min_subtotal_cents: 0, expires_at: Date.parse('2026-05-01T00:00:00.000Z') },
  ];
}

/** Default "now" for tests: 2026-06-01T12:00:00Z. */
export const DEFAULT_NOW = Date.parse('2026-06-01T12:00:00.000Z');
