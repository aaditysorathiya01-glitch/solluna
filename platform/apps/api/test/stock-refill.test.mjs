// "In stock, but 0 on Flipkart" (owner, 25 Dec 2026): when the dashboard offers a refill, and how many each SKU gets.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { refillOffer, packsFrom } = require('../dist/apps/api/src/stock/stock-days.js');
const now = new Date('2026-12-25T08:00:00Z');
const base = { balance: 113, monthly: 60, recent: { units: 0, days: 7 }, fkUnits: 0, fkAt: new Date('2026-12-25T07:30:00Z'), fkListed: 4, fkMinPack: 1, keepZeroBalance: null };
const show = (o) => refillOffer({ ...base, ...o }, now);

test('offered when units are in hand and Flipkart shows 0', () => { assert.equal(show({}), true); assert.equal(show({ balance: 4, monthly: 0 }), true); });
test('not offered: on sale, unknown, old figure, no active SKU, nothing in hand, pack too big', () => {
  for (const o of [{ fkUnits: 3 }, { fkUnits: null }, { fkAt: new Date('2026-12-23T07:30:00Z') }, { fkListed: 0 }, { fkListed: null }, { balance: 0 }, { balance: 2, fkMinPack: 3, monthly: 0 }]) assert.equal(show(o), false, JSON.stringify(o));
});
test('not offered at 2 days of stock or less', () => { assert.equal(show({ balance: 5 }), false); assert.equal(show({ balance: 6 }), true); });
test('kept at 0 until the stock has grown by 25%, at least 3 units', () => {
  assert.equal(show({ keepZeroBalance: 113 }), false); assert.equal(show({ balance: 141, keepZeroBalance: 113 }), false); assert.equal(show({ balance: 142, keepZeroBalance: 113 }), true);
  assert.equal(show({ balance: 6, monthly: 0, keepZeroBalance: 4 }), false); assert.equal(show({ balance: 7, monthly: 0, keepZeroBalance: 4 }), true);
});
test('a pack gets what the units can make', () => { assert.deepEqual([packsFrom(40, 1), packsFrom(40, 3), packsFrom(2, 3), packsFrom(0, 1)], [40, 13, 0, 0]); });
