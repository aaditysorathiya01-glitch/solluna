// Ratings watch (27 Dec 2026): only ratings the page shows, and falls told once.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const { checkedRatings, ratingChanges, ratingLine } = createRequire(import.meta.url)('../dist/apps/api/src/portal/ratings-watch.js');
const now = new Date('2026-12-27T14:00:00Z'), ago = (d) => new Date(now.getTime() - d * 86_400_000);
const row = (sku, rating, count = null) => ({ sku, title: '', rating, count });
const past = (...v) => v.map(([d, rating]) => ({ at: ago(d), rows: [row('a - 1', rating)] }));

test('a rating counts only when the page shows it next to the product', () => {
  const page = `Product Quality\nA - 1\nCotton pads\n4.2\n1,234 ratings\n${'x '.repeat(600)}\nB - 1\n3 ratings\nRating 3.9`;
  const got = checkedRatings([
    { sku: 'A - 1', title: 'Cotton pads', rating: 4.2, count: 1234 }, { sku: 'A - 1', title: '', rating: 4.2, count: 9 },
    { sku: 'B - 1', title: '', rating: 3.9, count: 77 }, { sku: 'B - 1', title: 'other', rating: 4.2, count: 3 },
    { sku: 'C - 1', title: '', rating: 4.2 }, { sku: 'A - 1', title: '', rating: 9 }, { sku: '', title: '', rating: 4.2 }, null,
  ], page);
  assert.deepEqual(got, [{ sku: 'A - 1', title: 'Cotton pads', rating: 4.2, count: 1234 }, { sku: 'B - 1', title: '', rating: 3.9, count: null }]);
  assert.deepEqual(checkedRatings([{ sku: 'A', title: '', rating: 4 }], 'A sold 4.25 14 4,000'), []);
  assert.equal(checkedRatings([{ sku: 'A', title: '', rating: 4 }], 'A rated 4.0').length, 1);
  assert.deepEqual(checkedRatings(undefined, page), []);
});
test('a slow fall is found, told once, and again only when it goes lower', () => {
  const at = (rating, p) => ratingChanges([row('A - 1', rating)], p, now)[0];
  assert.deepEqual([at(4.1, past([1, 4.2])).fell, at(4.1, past([1, 4.2])).newLow], [false, false]);
  const slow = at(4, past([1, 4.1], [2, 4.2]));
  assert.deepEqual([slow.fell, slow.newLow, slow.change, slow.best], [true, true, -0.2, 4.2]);
  assert.deepEqual([at(4, past([1, 4], [2, 4.2])).fell, at(4, past([1, 4], [2, 4.2])).newLow], [true, false]);
  assert.equal(at(3.9, past([1, 4], [2, 4.2])).newLow, true);
  assert.equal(at(4, past([31, 4.5])).fell, false);
  assert.deepEqual([at(4, []).since, at(4, []).fell], [null, false]);
  assert.equal(at(4.4, past([1, 4.2])).fell, false);
});
test('fallen products first, then the lowest rating', () => {
  const v = ratingChanges([row('B', 3), row('A - 1', 4, 12), row('C', 2.5)], past([3, 4.3]), now);
  assert.deepEqual(v.map((x) => x.sku), ['A - 1', 'C', 'B']);
  assert.match(ratingLine(v[0]), /A - 1: 4 \(12 ratings\), FELL from 4\.3 in the last 30 days/);
});
test('the daily check saves the ratings, alerts the owner once and shows the fall', async () => {
  for (const k of ['JWT_SECRET', 'DATABASE_URL']) process.env[k] ??= 'test-only-not-a-secret-test-only-value';
  const { ListingHealthService } = createRequire(import.meta.url)('../dist/apps/api/src/portal/listing-health.service.js');
  const runs = [], alerts = [];
  let shown = 4.3;
  const db = {
    portalRun: {
      create: async ({ data }) => { runs.push({ ...data, createdAt: new Date(Date.now() - (5 - runs.length) * 3_600_000) }); },
      findFirst: async () => runs.filter((r) => r.status === 'DONE').at(-1) ?? null,
      findMany: async ({ where }) => runs.filter((r) => !where.createdAt || (r.createdAt < where.createdAt.lt && r.createdAt >= where.createdAt.gte)).reverse(),
    },
    ownerMessage: { create: async ({ data }) => { alerts.push(data); } },
  };
  const pages = { view: async (_o, { page }) => (page === 'quality' ? `Opened Growth. Page text:\nA - 1\n${shown}\n50 ratings` : page === 'seller_lens' ? 'Could not read' : 'Opened x') };
  const s = new ListingHealthService(db, { assertOrg: async () => {} }, { log: async () => {} }, { context: async () => ({}), check: () => ({ allowed: true }) }, { configured: true }, pages, {}, {});
  Object.assign(s, { extract: async () => ({ counts: {}, issues: [], notes: '', titles: [] }), exact: async () => null, keywords: async () => undefined, ask: async () => ({ tips: [], ratings: [{ sku: 'A - 1', title: '', rating: shown, count: 50 }] }) });
  await s.run('o1', 'test'); assert.equal(alerts.length, 0);
  shown = 4; await s.run('o1', 'test'); assert.equal(alerts.length, 1); assert.match(alerts[0].body, /A - 1: 4 \(50 ratings\), FELL from 4\.3/);
  await s.run('o1', 'test'); assert.equal(alerts.length, 1);
  const v = await s.view({ type: 'CUSTOMER', organizationId: 'o1' });
  assert.equal(v.ratings[0].fell, true);
  assert.match(await s.text('o1'), /FELL from 4\.3/);
  pages.view = async (_o, { page }) => (page === 'quality' ? 'Could not read' : 'Opened x');
  await s.run('o1', 'test'); assert.equal(runs.at(-1).input.ratings, undefined); assert.match(await s.text('o1'), /Ratings: not read/);
});
