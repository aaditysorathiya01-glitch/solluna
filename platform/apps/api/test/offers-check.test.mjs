// Offers check (27 Dec 2026): only what the page shows, and a careful profit effect.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
for (const k of ['JWT_SECRET', 'DATABASE_URL']) process.env[k] ??= 'test-only-not-a-secret-test-only-value';
const require = createRequire(import.meta.url);
const { offersFromFlipkart, offerRows, offerCheck, offerLine, offerTerms } = require('../dist/apps/api/src/portal/offer-margin.js');
const { FlipkartOffersService } = require('../dist/apps/api/src/portal/flipkart-offers.service.js');
const { AdsHealthService, adsTop } = require('../dist/apps/api/src/portal/ads-health.service.js');
const { checkDue, quietHour } = require('../dist/apps/api/src/portal/daily-check.js');
// The shape Flipkart's offers page gets (1 Jan 2027).
const row = (offerId, sellerOfferTitle, percentage, burnShare, more = {}) => ({ offerId, sellerOfferTitle, burnShare, discountType: 'LISTING_DISCOUNT', startDate: 1798741800000, endDate: 1801420199000, participationStatus: 'NOT_OPTED', valueToBuyer: { tiers: [{ hurdle: null, giveAway: { giveAwayDataType: 'PERCENTAGE_DISCOUNT', percentage, maxDiscount: null } }], hurdleOn: 'LISTING' }, ...more });
const raw = [row('nb:1', 'Get extra 10% Off', 10, 50), row('nb:2', 'HHS_Extra_12%_OFF', 12, 100), row('nb:3', 'Min 50% off on MRP', 50, 100), row('nb:4', 'Buy 2 get 10%', 10, 100, { valueToBuyer: { tiers: [{ hurdle: 2, giveAway: { giveAwayDataType: 'PERCENTAGE_DISCOUNT', percentage: 10 } }] } }), row('nb:5', 'Extra 10', 10, 30)];
const rooms = [{ item: 'A', room: 12, loss: false, estimated: false }, { item: 'B', room: 5, loss: false, estimated: true }, { item: 'C', room: null, loss: false, estimated: false }, { item: 'D', room: -3, loss: true, estimated: false }];


test("Flipkart's own list: every offer once, its dates, and who pays only when that is clear", () => {
  const [a, b, c, d, e, f] = offersFromFlipkart([...raw, raw[0], null, {}]);
  assert.deepEqual([a.name, a.discount, a.percent, a.basis, a.sellerShare, a.starts, a.ends, a.status], ['Get extra 10% Off', '10% off', 10, 'EXTRA', 50, '1 Jan 2027', '31 Jan 2027', 'Not joined']);
  assert.deepEqual([b.name, b.basis, b.sellerShare], ['HHS Extra 12% OFF', 'EXTRA', 100]);
  assert.deepEqual([c.basis, d.basis, d.discount, e.sellerShare, f], ['MRP', 'UNCLEAR', '10% off with a condition', null, undefined]);
  assert.equal(offerRows({ result: {} }), null); assert.equal(offerRows(null), null); assert.deepEqual(offerRows({ result: { promotionDataList: [] } }), []);
});
test('profit effect: shared cost, careful when the share is not clear, unknown for other offers', () => {
  const o = offersFromFlipkart(raw);
  const c = offerCheck(o[0], rooms);
  assert.deepEqual([c.cost, c.assumed, c.keeps, c.loses, c.unknown, c.estimated], [5, false, [{ item: 'A', left: 7 }], ['B', 'D'], ['C'], true]);
  const full = offerCheck(o[4], rooms);
  assert.deepEqual([full.cost, full.assumed, full.keeps], [10, true, [{ item: 'A', left: 2 }]]);
  assert.equal(offerCheck(o[2], rooms), null); assert.equal(offerCheck(o[3], rooms), null); assert.equal(offerCheck(o[0], []), null);
  assert.match(offerLine(o[0], c), /you pay 50% of the discount.*Costs you 5% of the price\. Keeps a profit: A \(7% left\)\. Loses money: B, D\. Not known.*C\. Estimated/);
  assert.match(offerLine(o[2], null), /Profit effect not known/);
});
test('a missed 8 PM check is made up later, twice at most, never in the hours of the other bots', () => {
  const at = (t) => new Date(`${t}:00+05:30`), run = (status, t) => ({ status, createdAt: at(t) });
  assert.equal(checkDue(at('2027-01-01T18:30'), [run('DONE', '2026-12-25T20:02')]), true, 'server was down for a week');
  assert.equal(checkDue(at('2027-01-01T18:30'), [run('DONE', '2026-12-31T20:02')]), false);
  assert.equal(checkDue(at('2027-01-01T20:00'), [run('DONE', '2027-01-01T18:30')]), true);
  assert.equal(checkDue(at('2027-01-01T20:10'), [run('FAILED', '2027-01-01T20:01')]), false);
  assert.equal(checkDue(at('2027-01-01T20:40'), [run('FAILED', '2027-01-01T20:01')]), true);
  assert.equal(checkDue(at('2027-01-01T23:40'), [run('FAILED', '2027-01-01T20:01'), run('FAILED', '2027-01-01T20:40')]), false);
  assert.deepEqual(['11:00', '16:05', '19:00', '20:00', '00:30'].map((h) => quietHour(at(`2027-01-01T${h}`))), [false, false, false, true, true]);
});
test('ads: 0 campaigns is a result with wallet and spend; a page that did not load is a failure', async () => {
  const top = 'Available wallet balance:\n₹1,592.00\nShowing data from 1st Dec 2026 to 31st Dec 2026\nAd Spends\n₹0.00\nPrevious 30 Days : ₹0.00\nTotal Revenue\nRevenue\n₹0.00\n';
  assert.deepEqual(adsTop(`${top}Showing 0 Campaigns`), { count: 0, period: '1st Dec 2026 to 31st Dec 2026', wallet: '₹1,592.00', spend: '₹0.00', revenue: '₹0.00' });
  assert.equal(adsTop('Loading..').count, null);
  const runs = []; let page = `${top}Showing 0 Campaigns`, asked = 0;
  const db = { portalRun: { create: async ({ data }) => { runs.push(data); }, findFirst: async () => null }, ownerMessage: { create: async () => {} } };
  const s = new AdsHealthService(db, {}, { log: async () => {} }, {}, { configured: true }, {}, {});
  s.campaignPage = async () => page; s.extract = async () => { asked++; return { campaigns: [{ name: 'X', status: 'Paused', budget: '', spend: '₹50', sales: '₹0', roi: '', views: '', clicks: '', orders: '' }], notes: '' }; };
  await s.run('o', 't'); assert.deepEqual([runs[0].status, runs[0].input.wallet, runs[0].input.campaigns, asked], ['DONE', '₹1,592.00', [], 0]);
  page = `${top}Showing 2 Campaigns`; await s.run('o', 't'); assert.deepEqual([runs[1].input.flags.length, runs[1].input.notes], [2, 'Flipkart shows 2 campaigns; 1 are listed here.']);
  page = 'Loading..'; await s.run('o', 't'); assert.equal(runs[2].status, 'FAILED');
});
test('the daily read saves the offers, tells the owner about new ones once, and joins nothing', async () => {
  const runs = [], alerts = []; let list = raw.slice(0, 1);
  const done = () => runs.filter((r) => r.status === 'DONE').at(-1) ?? null;
  const db = { portalRun: { create: async ({ data }) => { runs.push({ ...data, createdAt: new Date() }); }, findFirst: async () => done(), findMany: async () => [...runs].reverse() }, promotionRequest: { findMany: async () => [] }, ownerMessage: { create: async ({ data }) => { alerts.push(data.body); } } };
  const s = new FlipkartOffersService(db, { assertOrg: async () => {} }, { log: async () => {} }, { context: async () => ({}), check: () => ({ allowed: true }) }, { configured: true }, {}, {}, { profitRoom: async () => ({ month: 'November 2026', items: rooms }) });
  s.read = async () => { if (!list) throw new Error('not shown'); return { offers: offersFromFlipkart(list), notes: '' }; };
  await s.run('o1', 'test'); assert.equal(alerts.length, 1); assert.match(alerts[0], /1 new offer.*Get extra 10% Off.*Nothing was joined/s);
  await s.run('o1', 'test'); assert.equal(alerts.length, 1);
  list = raw; await s.run('o1', 'test'); assert.equal(alerts.length, 2); assert.doesNotMatch(alerts[1], /Get extra 10% Off/);
  const v = await s.view({ type: 'CUSTOMER', organizationId: 'o1' });
  assert.deepEqual([v.latest.month, v.latest.offers.length, v.latest.offers[0].isNew, v.latest.offers[1].isNew, v.latest.offers[0].check.cost], ['November 2026', 5, false, true, 5]);
  assert.match(await s.text('o1'), /published November 2026 P&L.*The client has approved none so far/s);
  list = null; await s.run('o1', 'test');
  assert.equal(runs.at(-1).status, 'FAILED'); assert.ok((await s.view({ type: 'CUSTOMER', organizationId: 'o1' })).failed);
});

test('join: only with the client\'s yes to these terms and products; joined only when Flipkart says so; new terms need a new yes', async () => {
  const reqs = [], approvals = [], told = [], alerts = []; let list = structuredClone(raw);
  const tbl = (rows) => ({ create: async ({ data }) => { const x = { id: `i${rows.length}`, ...data }; rows.push(x); return x; }, update: async ({ where, data }) => Object.assign(rows.find((x) => x.id === where.id), data), updateMany: async () => {}, findMany: async ({ where }) => rows.filter((x) => where.status.in.includes(x.status)) });
  const db = { promotionRequest: tbl(reqs), approval: tbl(approvals), skuItem: { findMany: async () => [{ sku: 'A - 1' }] }, portalRun: { create: async () => {}, findFirst: async () => ({ createdAt: new Date(), input: { offers: offersFromFlipkart(list), newKeys: [] } }) }, ownerMessage: { create: async ({ data }) => { alerts.push(data.body); } } };
  db.$transaction = async (f) => (Array.isArray(f) ? Promise.all(f) : f(db));
  const s = new FlipkartOffersService(db, { assertOrg: async () => {} }, { log: async () => {} }, { context: async () => ({}), check: () => ({ allowed: true }) }, { configured: true }, { use: async () => { throw new Error('page not open'); } }, {}, { profitRoom: async () => ({ month: 'x', items: rooms }) }, { clientTurnListeners: [async (_o, t) => { told.push(t); }] });
  s.log = { log() {}, warn() {} };
  const u = { id: 'u', type: 'CUSTOMER', organizationId: 'o' }, o = offersFromFlipkart(list)[0], yes = { id: o.id, terms: offerTerms(o), items: ['A'] };
  await assert.rejects(s.join(u, { ...yes, items: [] }), /at least one/); await assert.rejects(s.join(u, { ...yes, items: ['Z'] }), /not found/); await assert.rejects(s.join(u, { ...yes, terms: 'old' }), /changed the terms/);
  await s.join(u, yes); await new Promise((d) => setTimeout(d, 20));
  assert.deepEqual([approvals[0].actionType, approvals[0].status, approvals[0].decidedById, approvals[0].parameters.items, reqs[0].status], ['PRICE_CHANGE', 'APPROVED', 'u', ['A'], 'CLIENT_APPROVED']);
  assert.match(alerts[0], /Only these products: A \(SKUs: A - 1\)/); await assert.rejects(s.join(u, yes), /already approved/);
  await s.confirm('o', offersFromFlipkart(list)); assert.equal(reqs[0].status, 'CLIENT_APPROVED'); assert.equal(told.length, 0);
  list[0].burnShare = 100; await s.confirm('o', offersFromFlipkart(list)); assert.deepEqual([reqs[0].status, approvals[0].status], ['CLIENT_APPROVAL_REQUIRED', 'EXPIRED']);
  await s.join(u, { ...yes, terms: offerTerms(offersFromFlipkart(list)[0]) });
  list[0].participationStatus = 'OPTED_IN'; await s.confirm('o', offersFromFlipkart(list)); assert.equal(reqs[1].status, 'APPROVED'); assert.match(told.at(-1), /as joined/);
  await s.join(u, { id: 'nb:2', terms: offerTerms(offersFromFlipkart(list)[1]), items: ['A'] }); await s.cancel(u, { id: 'nb:2' }); assert.deepEqual([reqs.at(-1).status, approvals.at(-1).status], ['CLOSED', 'DECLINED']);
});
