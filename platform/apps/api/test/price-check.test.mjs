// Price and profit calculator (30 Dec 2026): from the client's own orders, a range instead of a guessed fee.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const { priceBases, atPrice } = createRequire(import.meta.url)('../dist/apps/api/src/reports/price-check.js');
let n = 0;
const line = (o = {}) => { const l = { orderItemId: String(++n), sku: 'A X 2 - 1', item: 'A', packQty: 2, qty: 1, settled: true, status: 'DELIVERED', returnType: null, sale: 200, offer: 0, addons: 0, spf: 0, fee: -50, taxes: -5, refund: 0, unitCost: 50, ...o }; return { ...l, bank: l.sale + l.offer + l.addons + l.spf + l.fee + l.taxes + l.refund }; };
const many = (k, o) => Array.from({ length: k }, () => line(o));
const back = () => line({ status: 'RETURNED', returnType: 'Customer Return', refund: -200, fee: -20, taxes: 0 });
const bases = (lines, sure = true) => priceBases(lines, '2026-11', () => sure);

test('per kept order: value, cut, returns spread over kept orders, pack cost, profit', () => {
  const [b] = bases([...many(5), back(), line({ status: 'CANCELLED', refund: -200, fee: -10, taxes: 0 })]);
  assert.deepEqual([b.orders, b.returned, b.value, b.cut, b.payout, b.returnCost, b.cost, b.profit, b.floorPayout, b.costConfirmed], [5, 1, 200, 55, 145, 6, 100, 39, 106, true]);
  assert.equal(bases(many(4)).length, 0, 'too few orders');
  assert.equal(bases([...many(3), ...many(4, { qty: 2 })]).length, 0, 'two packs in one order are left out');
  const twice = many(6); twice[1].orderItemId = twice[0].orderItemId; assert.equal(bases(twice).length, 0, 'an order item listed twice is left out');
  assert.equal(bases([...many(3), ...many(4, { settled: false })]).length, 0, 'not settled yet');
  const [m] = bases(many(5, { unitCost: null })); assert.deepEqual([m.cost, m.profit, m.costConfirmed, atPrice(m, 180)], [null, null, false, null]);
  assert.equal(bases(many(5), false)[0].costConfirmed, false);
});
test('a new price: same cut in rupees or in percent; the lowest price; orders for the same total profit', () => {
  const [b] = bases([...many(5), back()]); // profit 41, floor payout 104
  const r = atPrice(b, 180);
  assert.deepEqual([r.payout, r.profit, r.floor, r.ordersNeeded, r.now], [[125, 130.5], [21, 26.5], [143.45, 159], [8, 10], 41]);
  const same = atPrice(b, 200); assert.deepEqual([same.payout, same.profit, same.ordersNeeded], [[145, 145], [41, 41], [5, 5]]);
  const up = atPrice(b, 250); assert.deepEqual([up.profit, up.ordersNeeded], [[77.25, 91], [3, 3]]);
  const low = atPrice(b, 150); assert.deepEqual([low.profit, low.ordersNeeded], [[-9, 4.75], null]);
  for (const p of r.floor) assert.ok(Math.max(...atPrice(b, p).profit) >= -0.01);
  assert.ok(atPrice(b, r.floor[1]).profit[0] >= -0.01, 'at the higher floor there is no loss either way');
});
test('protection fund money is not treated as part of the price; a loss now gives no order target', () => {
  const [b] = bases(many(5, { spf: 10 })); assert.deepEqual([b.value, b.payout, atPrice(b, 200).payout], [200, 155, [155, 155]]);
  const [l] = bases(many(5, { unitCost: 90 })); assert.equal(l.profit, -35); assert.equal(atPrice(l, 300).ordersNeeded, null);
});
