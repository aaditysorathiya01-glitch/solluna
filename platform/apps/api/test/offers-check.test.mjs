// Offers check (27 Dec 2026): only what the page shows, and a careful profit effect.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
for (const k of ['JWT_SECRET', 'DATABASE_URL']) process.env[k] ??= 'test-only-not-a-secret-test-only-value';
const require = createRequire(import.meta.url);
const { checkedOffers, offerCheck, offerLine } = require('../dist/apps/api/src/portal/offer-margin.js');
const { FlipkartOffersService } = require('../dist/apps/api/src/portal/flipkart-offers.service.js');
const PAGE = `Offers\nHighly Recommended\nNew Year Sale\nExtra 10% off\nSeller share 50%\n1 Jan 2027 to 5 Jan 2027\n24 products\nWeekend Deal\nExtra 12% off\nFashion Days\nMin 50% off on MRP\nBank Offer\nUp to 10% off`;
const raw = [
  { name: 'New Year Sale', discount: 'Extra 10% off', percent: 10, sellerShare: 50, starts: '1 Jan 2027', ends: '5 Jan 2027', joinBy: '31 Dec 2026', products: '24 products', status: '' },
  { name: 'Weekend Deal', discount: 'Extra 12% off', percent: 2, sellerShare: 50 }, { name: 'Fashion Days', discount: 'Min 50% off on MRP', percent: 50, sellerShare: null },
  { name: 'Bank Offer', discount: 'Up to 10% off', percent: 10 }, { name: 'Made up', discount: 'Extra 10% off', percent: 10 }, null,
];
const rooms = [{ item: 'A', room: 12, loss: false, estimated: false }, { item: 'B', room: 5, loss: false, estimated: true }, { item: 'C', room: null, loss: false, estimated: false }, { item: 'D', room: -3, loss: true, estimated: false }];

test('values not on the page are emptied; a share belongs to its own offer', () => {
  const [a, b, c, d, e] = checkedOffers(raw, PAGE);
  assert.deepEqual([a.percent, a.basis, a.sellerShare, a.ends, a.joinBy, a.products], [10, 'EXTRA', 50, '5 Jan 2027', '', '24 products']);
  assert.deepEqual([b.percent, b.sellerShare, b.basis], [null, null, 'UNCLEAR']); // 2% is not 12%, and 50% is the other offer's
  assert.deepEqual([c.basis, d.basis, e], ['MRP', 'UNCLEAR', undefined]);
  assert.equal(checkedOffers([{ name: 'New Year Sale', discount: 'Extra 10% off', percent: 10, sellerShare: 10 }], PAGE)[0].sellerShare, null);
  assert.deepEqual(checkedOffers('x', PAGE), []);
});
test('profit effect: shared cost, careful when the share is not shown, unknown for MRP offers', () => {
  const o = checkedOffers(raw, PAGE);
  const c = offerCheck(o[0], rooms);
  assert.deepEqual([c.cost, c.assumed, c.keeps, c.loses, c.unknown, c.estimated], [5, false, [{ item: 'A', left: 7 }], ['B', 'D'], ['C'], true]);
  const full = offerCheck({ ...o[0], sellerShare: null }, rooms);
  assert.deepEqual([full.cost, full.assumed, full.keeps], [10, true, [{ item: 'A', left: 2 }]]);
  assert.equal(offerCheck(o[2], rooms), null); assert.equal(offerCheck(o[0], []), null);
  assert.match(offerLine(o[0], c), /you pay 50% of the discount.*Costs you 5% of the price\. Keeps a profit: A \(7% left\)\. Loses money: B, D\. Not known.*C\. Estimated/);
  assert.match(offerLine(o[2], null), /Profit effect not known/);
});
test('the daily read saves the offers, tells the owner about new ones once, and joins nothing', async () => {
  const runs = [], alerts = []; let list = raw.slice(0, 1), page = `Opened Growth. Page text:\n${PAGE}`;
  const done = () => runs.filter((r) => r.status === 'DONE').at(-1) ?? null;
  const db = { portalRun: { create: async ({ data }) => { runs.push({ ...data, createdAt: new Date() }); }, findFirst: async () => done(), findMany: async () => [...runs].reverse() }, ownerMessage: { create: async ({ data }) => { alerts.push(data.body); } } };
  const views = [];
  const s = new FlipkartOffersService(db, { assertOrg: async () => {} }, { log: async () => {} }, { context: async () => ({}), check: () => ({ allowed: true }) }, { configured: true }, { view: async (_o, i) => { views.push(i.page); return page; } }, {}, { profitRoom: async () => ({ month: 'November 2026', items: rooms }) });
  s.extract = async (_o, t) => ({ offers: checkedOffers(list, t), notes: '' });
  await s.run('o1', 'test'); assert.equal(alerts.length, 1); assert.match(alerts[0], /1 new recommended offer.*New Year Sale.*Nothing was joined/s);
  await s.run('o1', 'test'); assert.equal(alerts.length, 1);
  list = raw; await s.run('o1', 'test'); assert.equal(alerts.length, 2); assert.doesNotMatch(alerts[1], /New Year Sale/);
  assert.deepEqual([...new Set(views)], ['offers']);
  const v = await s.view({ type: 'CUSTOMER', organizationId: 'o1' });
  assert.deepEqual([v.latest.month, v.latest.offers.length, v.latest.offers[0].isNew, v.latest.offers[1].isNew, v.latest.offers[0].check.cost], ['November 2026', 4, false, true, 5]);
  assert.match(await s.text('o1'), /published November 2026 P&L.*SOLLUNA has not joined any/s);
  page = 'Could not read Offers'; await s.run('o1', 'test');
  assert.equal(runs.at(-1).status, 'FAILED'); assert.ok((await s.view({ type: 'CUSTOMER', organizationId: 'o1' })).failed);
});
