import assert from 'node:assert/strict';
import { test } from 'node:test';
import { discountOf, orderTotals, priceUnit, roundHalfUp, unitTotal } from './pricing.ts';

test('roundHalfUp: half-up per research vectors', () => {
  for (const [x, bps, want] of [[1000, 1300, 130], [1050, 1300, 137], [50, 1300, 7], [150, 1300, 20], [250, 1300, 33], [49, 1300, 6],
    [51, 1300, 7], [10, 500, 1], [30, 500, 2], [70, 500, 4], [1, 500, 0], [5000, 1, 1], [4999, 1, 0], [15000, 1, 2], [0, 1300, 0],
    [200_000_000, 2500, 50_000_000]] as const) assert.equal(roundHalfUp(x, bps), want, `${x}@${bps}`);
});

test('discountOf: percent floors, amount caps at price', () => {
  assert.equal(discountOf(999, { type: 'percent', value: 15 }), 149);
  assert.equal(discountOf(5, { type: 'percent', value: 10 }), 0);
  assert.equal(discountOf(999, { type: 'percent', value: 100 }), 999);
  assert.equal(discountOf(1, { type: 'percent', value: 99 }), 0);
  assert.equal(discountOf(300, { type: 'amount', value: 500 }), 300);
  assert.equal(discountOf(1000, { type: 'amount', value: 500 }), 500);
  assert.equal(discountOf(1000, null), 0);
});

test('priceUnit + orderTotals: whole tickets and per-ticket rounding', () => {
  const u = priceUnit({ price_cents: 1000, fee_cents: 150 }, 1300, { type: 'percent', value: 10 });
  assert.deepEqual(u, { price: 1000, discount: 100, fee: 150, tax: 137 });
  assert.equal(unitTotal(u), 1187);
  assert.equal(unitTotal(priceUnit({ price_cents: 0, fee_cents: 150 }, 1300, null)), 170, 'a fee makes a 0-price ticket non-free');
  assert.equal(unitTotal(priceUnit({ price_cents: 1000, fee_cents: 0 }, 1300, { type: 'percent', value: 100 })), 0);
  assert.equal(unitTotal(priceUnit({ price_cents: 1000, fee_cents: 150 }, 1300, { type: 'amount', value: 5000 })), 170, 'fee kept and taxed');
  assert.deepEqual(orderTotals([{ n: 3, ...u }]), { subtotal: 3000, discount: 300, fees: 450, tax: 411, total: 3561 }, 'tax 3x137, not round(3x136.5)');
  assert.deepEqual(orderTotals([{ n: 2, ...u }]), { subtotal: 2000, discount: 200, fees: 300, tax: 274, total: 2374 });
});
