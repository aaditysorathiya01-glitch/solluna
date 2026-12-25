// "Why returns" (25 Dec 2026): counts, rate and reasons from saved moves.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { returnInsights, reasonTip, insightText } = require('../dist/apps/api/src/stock/return-insights.js');
const now = new Date('2026-12-25T08:00:00Z'), ago = (d) => new Date(now.getTime() - d * 86_400_000);
const ret = (item, type = 'customer_return', subReason = 'DAMAGED_PRODUCT', d = 2, sku = `${item} - 1`) => ({ item, sku, type, reason: 'OTHER', subReason, at: ago(d) });
const many = (n, f) => Array.from({ length: n }, f);
const order = (item, d = 5, units = -1) => ({ item, units, at: ago(d) });

test('per item: rate, customer and courier apart, reasons only from customers, higher than usual', () => {
  const x = returnInsights([...many(6, () => ret('A')), ret('A', 'courier_return', 'ORDER_CANCELLED'), ret('B'), ret('B', 'customer_return', 'x', 40)], [...many(41, () => order('A')), order('A', 4, 1), ...many(160, () => order('B', 5, -3))], ago(60), ago(60), now);
  assert.deepEqual([x.days, x.returns, x.customer, x.courier, x.orders, x.rate], [30, 8, 7, 1, 200, 4]);
  const [a, b] = x.items;
  assert.deepEqual([a.item, a.returns, a.orders, a.rate, a.high, a.reasons], ['A', 7, 40, 17.5, true, [{ reason: 'Damaged product', count: 6 }]]);
  assert.deepEqual([b.returns, b.rate, b.high], [1, 0.6, false]);
  assert.match(insightText(x), /A: 7 \(customer 6, courier 1\), 17\.5 returns per 100 orders, HIGHER/);
});
test('no rate with few orders, a short history or no order check; the window starts when both checks run', () => {
  assert.equal(returnInsights([ret('A')], many(19, () => order('A')), ago(60), ago(60), now).items[0].rate, null);
  const short = returnInsights([ret('A'), ret('A', 'customer_return', 'x', 9)], many(50, () => order('A', 2)), ago(5), ago(20), now);
  assert.deepEqual([short.days, short.returns, short.rate], [5, 1, null]);
  assert.equal(returnInsights([ret('A')], [], null, ago(20), now).rate, null);
  assert.match(insightText(returnInsights([], [], null, null, now)), /No Flipkart returns/);
});
test('tips only for clear reasons', () => {
  assert.match(reasonTip('MISSING_ITEM'), /Count/); assert.match(reasonTip('Wrong product delivered'), /Match/); assert.match(reasonTip('damaged_product'), /packing/);
  assert.equal(reasonTip('Customer changed mind'), null); assert.equal(reasonTip(''), null);
});
