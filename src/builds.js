// "Release builds" of ShopCart. Each regression build is the correct code with ONE bug switched on.
// The switches live next to the correct code in app.js / pricing.js (search for `bug('<name>')`),
// so every regression is a small, reviewable diff over the correct implementation.

export const REGRESSIONS = {
  'float-money':
    'order total computed in float dollars and multiplied back by 100 without rounding',
  'coupon-stacks':
    'the "one coupon per cart" check was dropped: applying the same coupon twice doubles the discount',
  'qty-off-by-one':
    'quantity limit check uses `>= MAX` instead of `> MAX`: the documented max (10) is rejected',
  '500-on-bad-input':
    'add-item request validation removed: a missing/non-string product_id crashes the handler (500)',
  'bola-cart':
    'cart lookup no longer checks ownership: any user can read/modify another user\'s cart',
  'idempotency-ignored':
    'checkout no longer looks up the Idempotency-Key: a retried checkout is not replayed',
  'idempotency-race':
    'the "in progress" write moved after the payment await: concurrent retries create duplicate orders',
  'pagination-drop-last':
    'page end computed as min(offset+limit, total-1): the very last product is never listed',
  'contract-rename':
    'cart/order line field `line_total_cents` renamed to `line_total`',
  'tax-before-discount':
    'tax charged on the undiscounted subtotal',
  'inventory-not-decremented':
    'checkout no longer decrements stock',
  'stale-price':
    'checkout prices lines with the price captured when the item was added, not the current price',
  'coupon-expiry-inclusive':
    'coupon expiry check uses `now <= expires_at`: a coupon is still accepted at its exact expiry instant',
};

export const TARGETS = ['correct', ...Object.keys(REGRESSIONS)];

export function resolveTarget(target = process.env.TARGET || 'correct') {
  if (!TARGETS.includes(target)) {
    throw new Error(`unknown TARGET "${target}". Known: ${TARGETS.join(', ')}`);
  }
  return target;
}

/** Returns bug(name) -> boolean for the given target build. */
export function bugsFor(target) {
  resolveTarget(target);
  return (name) => {
    if (!(name in REGRESSIONS)) throw new Error(`unknown regression switch ${name}`);
    return target === name;
  };
}
