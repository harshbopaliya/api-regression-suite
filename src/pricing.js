// Pricing rules. All arithmetic is on integer cents.
//
//   subtotal  = sum(quantity * unit_price)
//   discount  = coupon (percent: floor(subtotal * pct / 100); fixed: amount), clamped to subtotal,
//               0 if subtotal < coupon.min_subtotal
//   tax       = round_half_up((subtotal - discount) * 8.25%)
//   shipping  = 0 for an empty cart; 0 if (subtotal - discount) >= $50.00; otherwise $5.99
//   total     = subtotal - discount + tax + shipping

export const TAX_BPS = 825; // 8.25%
export const FREE_SHIPPING_MIN_CENTS = 5000;
export const SHIPPING_CENTS = 599;
export const MAX_QTY = 10;

/** round_half_up(amount * bps / 10000) using integers only. */
export function applyBps(amountCents, bps) {
  return Math.floor((amountCents * bps + 5000) / 10000);
}

export function couponDiscount(coupon, subtotal) {
  if (subtotal < coupon.min_subtotal_cents) return 0;
  if (coupon.kind === 'percent') return Math.floor((subtotal * coupon.percent) / 100);
  return coupon.amount_cents;
}

/**
 * @param lines   [{ quantity, unit_price_cents }]
 * @param coupons coupon records applied to the cart (normally 0 or 1)
 * @param bug     bug(name) switch for regression builds
 */
export function computeTotals(lines, coupons, bug) {
  const subtotal = lines.reduce((s, l) => s + l.quantity * l.unit_price_cents, 0);
  let discount = coupons.reduce((s, c) => s + couponDiscount(c, subtotal), 0);
  discount = Math.min(discount, subtotal);
  const discounted = subtotal - discount;

  const taxable = bug('tax-before-discount') ? subtotal : discounted;
  const tax = applyBps(taxable, TAX_BPS);
  const shipping = lines.length === 0 || discounted >= FREE_SHIPPING_MIN_CENTS ? 0 : SHIPPING_CENTS;

  let total;
  if (bug('float-money')) {
    // REGRESSION: "display-friendly" dollars arithmetic, converted back without rounding.
    total = (subtotal / 100 - discount / 100 + tax / 100 + shipping / 100) * 100;
  } else {
    total = discounted + tax + shipping;
  }
  return {
    subtotal_cents: subtotal,
    discount_cents: discount,
    tax_cents: tax,
    shipping_cents: shipping,
    total_cents: total,
  };
}
