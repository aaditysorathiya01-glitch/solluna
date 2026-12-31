// Payment check (28 Dec 2026): delivered without a payment, unusual charges, cuts on cancelled orders.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const { checkPayments, joinChecks, unpaidIds } = createRequire(import.meta.url)('../dist/apps/api/src/reports/payment-check.js');
let n = 0;
const line = (o = {}) => { const id = String(o.id ?? 1000 + ++n); return { id, oid: `OD${id}`, d: '2026-10-05', st: 'DELIVERED', del: 1, sku: 'A - 1', q: 1, share: 1, set: 1, sale: 200, offer: 0, my: 0, add: 0, spf: 0, fee: -40, tax: -5, ref: 0, fk: 0, refAll: 0, ...o, id }; };
const none = { set: 0, sale: 0, fee: 0, tax: 0 };
const many = (k, o) => Array.from({ length: k }, () => line(o));
const month = (lines, o = {}) => ({ period: '2026-10', settledThrough: '2026-11-20', through: '2026-11-20', paid: {}, lines, ...o });

test('delivered without a payment: 30 days or more is due, newer may still come, later payments are taken off', () => {
  const lines = [...many(3), line({ id: 1, ...none }), line({ id: 2, ...none, d: '2026-10-31' }), line({ id: 3, ...none, sku: 'NEW' }), line({ id: 4, ...none, st: 'CANCELLED' }), line({ id: 5, ...none, st: 'RETURNED' }), line({ id: 6, ...none, st: 'IN_TRANSIT' })];
  assert.deepEqual(unpaidIds(lines), ['1', '2', '3']);
  const r = checkPayments([month(lines)]);
  assert.deepEqual(r.unpaid.map((x) => [x.id, x.days, x.due, x.expected]), [['1', 46, true, 155], ['3', 46, true, null], ['2', 20, false, 155]]);
  assert.deepEqual(r.due, { count: 2, amount: 155, unpriced: 1 });
  assert.deepEqual(checkPayments([month(lines, { paid: { 1: 150, 3: 0 }, through: '2026-12-20' })]).unpaid.map((x) => [x.id, x.days, x.due]), [['2', 50, true]]);
  assert.equal(checkPayments([month([line({ id: 9, ...none, share: 0.5 }), line({ id: 9, ...none, share: 0.5 })])]).unpaid.length, 1, 'one order item listed twice counts once');
  assert.equal(checkPayments([]).due.count, 0);
  const two = [month(lines), month([...many(3), line({ id: 8, ...none, d: '2026-09-05' })], { period: '2026-09' })];
  assert.deepEqual(joinChecks(two.map((m) => checkPayments([m]))), checkPayments(two), 'month by month gives the same as all at once');
});
test('unusual charge: only against the same SKU, quantity and price, never on common differences or few orders', () => {
  const odd = line({ id: 20, fee: -105 });
  const r = checkPayments([month([...many(9), odd])]);
  assert.deepEqual(r.fees.map((x) => [x.id, x.charged, x.usual, x.extra]), [['20', 110, 45, 65]]); assert.equal(r.feeExtra, 65);
  assert.equal(checkPayments([month([...many(6), odd])]).fees.length, 0, 'fewer than 8 orders');
  assert.equal(checkPayments([month([...many(9), ...many(4, { fee: -105 })])]).fees.length, 0, 'many higher ones are a normal difference');
  assert.equal(checkPayments([month([...many(9), line({ fee: -105, sale: 500 })])]).fees.length, 0, 'another price');
  assert.equal(checkPayments([month([...many(9), line({ fee: -105, q: 2 })])]).fees.length, 0, 'another quantity');
  assert.equal(checkPayments([month([...many(9), line({ fee: -65 })])]).fees.length, 0, 'less than 30 rupees or 1.5 times');
  assert.equal(checkPayments([month([...many(9), line({ fee: -105, ref: -200, refAll: -200 })])]).fees.length, 0, 'refunded orders are not compared');
});
test('money taken for a cancelled order; a refund that only takes the sale back is nothing', () => {
  const c = { st: 'CANCELLED', del: 0 };
  const r = checkPayments([month([line({ id: 30, ...c, ref: -200, fee: -20, tax: -3.6 }), line({ id: 31, ...c, ref: -200, fee: 0, tax: 0 }), line({ ...c, ...none })])]);
  assert.deepEqual(r.cuts.map((x) => [x.id, x.amount]), [['30', 23.6]]); assert.equal(r.cutTotal, 23.6);
});
