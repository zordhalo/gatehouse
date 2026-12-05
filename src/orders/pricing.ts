// Addendum B pricing (D99): pure integer math, no floats. Every intermediate stays below 2^53
// (max x*bps*2 = 2e8*2500*2 = 1e12; max percent product 1e8*100 = 1e10).
export type Discount = { type: 'percent' | 'amount'; value: number };
export type Unit = { price: number; discount: number; fee: number; tax: number };

/** round_half_up(x * bps / 10000) for integers x, bps >= 0, i.e. floor((2*x*bps + 10000) / 20000). */
export const roundHalfUp = (x: number, bps: number) => { const a = x * bps * 2 + 10000; return (a - (a % 20000)) / 20000; };

/** Per-ticket discount for an ELIGIBLE ticket type (callers pass null otherwise). Never touches fees. */
export const discountOf = (price: number, d: Discount | null) =>
  !d ? 0 : d.type === 'amount' ? Math.min(d.value, price) : (price * d.value - ((price * d.value) % 100)) / 100;

/** One ticket: fee is never discounted; tax is on (price_paid + fee), rounded per ticket. */
export function priceUnit(tt: { price_cents: number | string; fee_cents: number | string }, taxBps: number, d: Discount | null): Unit {
  const price = Number(tt.price_cents), fee = Number(tt.fee_cents);
  const discount = discountOf(price, d);
  return { price, discount, fee, tax: roundHalfUp(price - discount + fee, Number(taxBps)) };
}
export const unitTotal = (u: Unit) => u.price - u.discount + u.fee + u.tax;

/** Order totals are sums of per-ticket amounts (n x unit), never a re-rounded order tax. */
export function orderTotals(lines: { n: number; price: number; discount: number; fee: number; tax: number }[]) {
  const sum = (k: 'price' | 'discount' | 'fee' | 'tax') => lines.reduce((s, l) => s + l.n * l[k], 0);
  const subtotal = sum('price'), discount = sum('discount'), fees = sum('fee'), tax = sum('tax');
  return { subtotal, discount, fees, tax, total: subtotal - discount + fees + tax };
}
