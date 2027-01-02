// Flipkart ads plan (owner, 25 Dec 2026): the client chooses the days, ₹300 a day at least, never above the budget; break-even ROI from the P&L.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
process.env.JWT_SECRET ??= 'test-only-not-a-secret-test-only-not-a-secret';
const require = createRequire(import.meta.url);
require('reflect-metadata');
const { planDays, splitBudget, beforeTax, leastBudget } = require('../dist/apps/api/src/portal/flipkart-ads-plan.service.js');
const { OrdersPlService } = require('../dist/apps/api/src/reports/orders-pl.service.js');

test('the days the client chose are kept; under ₹300 a day is refused', () => {
  assert.deepEqual(planDays(5000, 7), { days: 7, daily: 605 });
  assert.deepEqual(planDays(31860, 90), { days: 90, daily: 300 });
  assert.equal(planDays(354, 1), null, 'one campaign needs 1,000 rupees before GST');
  assert.equal(planDays(1179, 3), null); assert.deepEqual(planDays(1180, 3), { days: 3, daily: 333 });
  assert.deepEqual([1, 3, 4, 7].map((d) => leastBudget(d)), [1180, 1180, 1416, 2478]);
  for (let d = 1; d <= 60; d++) { assert.ok(planDays(leastBudget(d), d), `${d}`); assert.equal(planDays(leastBudget(d) - 1, d), null, `${d}`); }
  assert.deepEqual(planDays(2478, 7), { days: 7, daily: 300 });
  assert.equal(planDays(2477, 7), null);
});

test('the split never goes above the budget and every product gets ₹300 a day and ₹1,000 in all', () => {
  const items = [{ monthly: 300 }, { monthly: 100 }, { monthly: 20 }];
  for (const [budget, days] of [[5000, 7], [2100, 7], [12000, 14], [27000, 90]]) {
    const r = splitBudget(items, budget, days);
    assert.ok(r.length >= 1);
    assert.ok(r.reduce((a, x) => a + x.budget, 0) <= budget);
    assert.ok(r.every((x) => x.daily >= 300 && x.daily * days <= x.budget && x.budget >= 1000));
  }
  assert.equal(splitBudget(items, 1800, 2).length, 1, 'two campaigns of 1,000 do not fit in 1,800');
});

test('break-even ROI = order value ÷ profit before ads; loss and missing cost are told apart', async () => {
  const L = (o) => ({ id: '', oid: '', d: '2026-11-01', st: 'DELIVERED', del: 1, sku: 'A', q: 1, share: 1, set: 1, sale: 100, offer: 0, my: 0, add: 0, spf: 0, fee: -20, tax: 0, ref: 0, fk: 0, refAll: 0, ...o });
  const s = Object.create(OrdersPlService.prototype);
  s.db = { ordersPl: { findFirst: async () => ({ periodMonth: new Date('2026-11-01'), lines: [L({}), L({}), L({ st: 'RETURNED', ref: -100, refAll: -100 }), L({ sku: 'B', fee: -60 }), L({ sku: 'C' })] }) } };
  s.mapping = async () => ({ saved: new Map(), get: (sku) => ({ item: sku, packQty: 1 }) });
  s.costs = async () => new Map([['A', { cost: 40, confirmed: true }], ['B', { cost: 50, confirmed: false }]]);
  const m = await s.adsBreakEven('org');
  assert.deepEqual(m.get('A'), { roi: 5, loss: false, estimated: false }); // 300 of orders, 60 profit after one return
  assert.deepEqual(m.get('B'), { roi: null, loss: true, estimated: true });
  assert.deepEqual(m.get('C'), { roi: null, loss: false, estimated: false });
});

test('no ads bot may click money words: wallet top-up, Pay Later, credit (owner)', () => {
  const { ADS_MONEY } = require('../dist/apps/api/src/portal/flipkart-ads-explore.service.js');
  for (const t of ['Pay Later', 'Paylater', 'Enable Pay-Later', 'Advertise Now, Pay Later', 'Add Money', 'Add funds', 'Top up', 'Recharge', 'Ad Credit Bonus Plan', 'For Your Wallet']) assert.ok(ADS_MONEY.test(t), t);
  for (const t of ['PLA', 'Smart ROI', 'Daily Budget', 'Next', 'Keywords', 'Add products']) assert.ok(!ADS_MONEY.test(t), t);
});

test('GST is inside the client budget: box amount + 18% never goes above it', () => {
  for (const b of [354, 2478, 5000, 9999, 31860]) assert.ok(beforeTax(b) * 1.18 <= b + 0.01, String(b));
});

test('the learning bot stops every saving request of Flipkart Ads and lets reads pass', () => {
  const { isAdsWrite } = require('../dist/apps/api/src/portal/flipkart-ads-explore.service.js');
  const api = 'https://seller.flipkart.com/fed-ads/api';
  assert.ok(isAdsWrite(api, JSON.stringify({ operationName: 'X', variables: {}, query: 'mutation X($a: Int) { x(a: $a) }' })));
  assert.ok(isAdsWrite(api, JSON.stringify([{ query: 'mutation {\n  x }' }])));
  assert.ok(!isAdsWrite(api, JSON.stringify({ operationName: 'getListings', query: 'query getListings($d: Z!) { getListings(data: $d) { totalCount } }' })));
});
