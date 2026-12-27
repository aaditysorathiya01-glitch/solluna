// Ratings watch (27 Dec 2026): only ratings the page shows, and falls told once.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const { checkedRatings, ratingChanges, ratingLine, newLines, checkedReasons, clientRatingNote } = createRequire(import.meta.url)('../dist/apps/api/src/portal/ratings-watch.js');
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
test('reasons need a real comment; the opened product is told apart from the list', () => {
  const list = 'Quality\nA - 1\n4.0\nB - 1\nbad smell', open = `${list}\nCustomer comments\nVery thin pads, leaks at night!\nCall me 98765 43210 for refund`;
  const text = newLines(list, open);
  assert.equal(text.includes('bad smell'), false);
  assert.deepEqual(checkedReasons([{ reason: 'Leakage', quotes: ['very thin pads, leaks at night!', 'made up words'] }, { reason: 'Smell', quotes: ['bad smell'] }, { reason: 'Refund <b>', quotes: ['Call me 98765 43210 for refund'] }, { reason: 'x', quotes: 'no' }, null], text),
    [{ reason: 'Leakage', quotes: ['very thin pads, leaks at night!'] }, { reason: 'Refund b', quotes: ['Call me [hidden] for refund'] }]);
  const v = ratingChanges([row('A - 1', 4)], past([1, 4.3]), now);
  const known = clientRatingNote(v, [{ sku: 'A - 1', title: '', read: true, reasons: [{ reason: 'Leakage', quotes: ['leaks at night'] }] }]);
  assert.match(known, /A - 1: 4, was 4\.3\. Customers say: Leakage \("leaks at night"\)/);
  assert.match(clientRatingNote(v, []), /could not be read, so the reason is not known/);
  const long = { reason: 'r'.repeat(80), quotes: ['q'.repeat(140), 'q'.repeat(140)] };
  const many = Array.from({ length: 9 }, (_, i) => ({ ...row(`S${i}`, 4), title: 't'.repeat(160) + i, best: 4.5, since: null, change: -0.5, fell: true, newLow: true }));
  assert.ok(clientRatingNote(many, many.map((m) => ({ sku: m.sku, title: m.title, read: true, reasons: [long, long, long] }))).length < 2490, 'the instructions must fit the job');
});
for (const k of ['JWT_SECRET', 'DATABASE_URL']) process.env[k] ??= 'test-only-not-a-secret-test-only-value';
const { ListingHealthService } = createRequire(import.meta.url)('../dist/apps/api/src/portal/listing-health.service.js');

/** The service with an in-memory database, a stand-in browser for the quality page and a stand-in manager queue. */
function setup() {
  const runs = [], alerts = [], jobs = [], w = { shown: 4.3, list: null, comment: 'Leaks at night, very thin', clicks: [], enabled: true };
  const html = () => `Product Quality Insights\nA - 1\n${w.list ?? w.shown}\n50 ratings`;
  let opened = false;
  const page = {
    goto: async () => { opened = false; }, waitForTimeout: async () => {}, url: () => 'https://seller.flipkart.com/index.html#dashboard/x', screenshot: async () => Buffer.from('x'),
    context: () => ({ waitForEvent: async () => null }), locator: () => ({ innerText: async () => (opened ? `${html()}\nCustomer comments\n${w.comment}\n${'-'.repeat(50)}` : html()) }),
    getByText: (t) => ({ first: () => ({ isVisible: async () => t === 'A - 1', click: async () => { w.clicks.push(t); opened = true; } }) }),
  };
  const db = {
    portalRun: {
      create: async ({ data }) => { runs.push({ id: `r${runs.length}`, ...structuredClone(data), createdAt: new Date(Date.now() - (50 - runs.length) * 60_000) }); },
      update: async ({ where, data }) => { Object.assign(runs.find((r) => r.id === where.id), JSON.parse(JSON.stringify(data))); },
      findFirst: async () => runs.filter((r) => r.kind === 'FLIPKART_LISTING_HEALTH' && r.status === 'DONE').at(-1) ?? null,
      findMany: async ({ where }) => structuredClone(runs.filter((r) => r.kind === where.kind && (where.input ? r.input.clientNote?.sent === false : !where.createdAt || (r.createdAt < where.createdAt.lt && r.createdAt >= where.createdAt.gte))).reverse()),
    },
    ownerMessage: { create: async ({ data }) => { alerts.push(data.body); } },
    agentRun: {
      findFirst: async ({ where }) => jobs.find((j) => (where.status ? where.status.in.includes(j.status) : j.note?.startsWith(where.note.startsWith))) ?? null,
      findUnique: async ({ where }) => jobs.find((j) => j.id === where.id) ?? null,
    },
  };
  const agent = { get enabled() { return w.enabled; }, enqueue: async (_o, t) => { jobs.push({ id: `j${jobs.length}`, status: 'QUEUED', note: `update:${t}` }); } };
  const pages = { view: async (_o, { page: p }) => (p === 'quality' ? `Opened Growth. Page text:\nA - 1\n${w.shown}\n50 ratings` : p === 'seller_lens' ? 'Could not read' : 'Opened x') };
  const bot = { configured: true, openPage: async () => ({ holder: { page }, close: async () => {} }), flipkartLogin: async () => {}, dismissPopups: async () => {} };
  const s = new ListingHealthService(db, { assertOrg: async () => {} }, { log: async () => {} }, { context: async () => ({}), check: () => ({ allowed: true }) }, bot, pages, agent, {});
  Object.assign(s, { extract: async () => ({ counts: {}, issues: [], notes: '', titles: [] }), exact: async () => null, keywords: async () => undefined,
    ask: async (_o, what) => (what === 'rating reasons' ? { comments: 1, reasons: [{ reason: 'Leakage', quotes: ['leaks at night'] }] } : { tips: [], ratings: [{ sku: 'A - 1', title: '', rating: w.shown, count: 50 }] }) });
  const last = () => runs.filter((r) => r.kind === 'FLIPKART_LISTING_HEALTH').at(-1).input;
  return { s, w, runs, alerts, jobs, pages, last };
}
test('a fall: comments read, owner and client told once, reason in the panel and the tool', async () => {
  const t = setup();
  await t.s.run('o1', 'test'); assert.equal(t.alerts.length, 0); assert.equal(t.last().clientNote, undefined);
  t.w.shown = 4; await t.s.run('o1', 'test');
  assert.equal(t.alerts.length, 1); assert.match(t.alerts[0], /A - 1: 4 \(50 ratings\), FELL from 4\.3.*Why: Leakage \("leaks at night"\)/); assert.match(t.alerts[0], /tells the client/);
  assert.deepEqual(t.w.clicks, ['A - 1']);
  assert.match(t.last().clientNote.text, /Leakage/);
  await t.s.run('o1', 'test'); assert.equal(t.alerts.length, 1); assert.equal(t.last().clientNote, undefined);
  const v = await t.s.view({ type: 'CUSTOMER', organizationId: 'o1' });
  assert.deepEqual([v.ratings[0].fell, v.ratings[0].why.reasons[0].reason], [true, 'Leakage']);
  assert.match(await t.s.text('o1'), /FELL from 4\.3.*Why: Leakage/);
  t.pages.view = async (_o, { page }) => (page === 'quality' ? 'Could not read' : 'Opened x');
  await t.s.run('o1', 'test'); assert.equal(t.last().ratings, undefined); assert.match(await t.s.text('o1'), /Ratings: not read/);
});
test('no comment on the page: no reason is given; a fall that is not confirmed never reaches the client', async () => {
  const t = setup(); await t.s.run('o1', 'test'); t.w.shown = 4; t.w.comment = 'No reviews yet'; await t.s.run('o1', 'test');
  assert.match(t.last().clientNote.text, /could not be read, so the reason is not known/); assert.doesNotMatch(t.last().clientNote.text, /Leakage/);
  const u = setup(); await u.s.run('o1', 'test'); u.w.shown = 4; u.w.list = 4.3; await u.s.run('o1', 'test');
  assert.equal(u.last().clientNote, undefined); assert.match(u.alerts[0], /client was not told/); assert.deepEqual(u.w.clicks, []);
});
test('the alert waits for working hours and a free chat, and is sent only when the manager job is done', async () => {
  const t = setup(); await t.s.run('o1', 'test'); t.w.shown = 4; t.w.enabled = false; await t.s.run('o1', 'test'); t.w.enabled = true;
  const sent = () => t.last().clientNote.sent, go = (open = true) => t.s.sendNotes(undefined, open);
  await go(false); assert.equal(t.jobs.length, 0);
  t.jobs.push({ id: 'other', status: 'QUEUED', note: null }); await go(); assert.equal(t.jobs.length, 1); t.jobs.length = 0;
  await go(); await go(); assert.deepEqual([t.jobs.length, sent()], [1, false]);
  Object.assign(t.jobs[0], { status: 'DONE', note: null }); t.jobs[0].id = t.last().clientNote.job; // the client's own message took the job over
  t.jobs.push(); await go(); assert.deepEqual([t.jobs.length, sent()], [2, false]);
  t.jobs[1].status = 'FAILED'; await go(); t.jobs[2].status = 'FAILED'; await go(); assert.deepEqual([t.jobs.length, sent()], [3, false]);
  const u = setup(); await u.s.run('o1', 'test'); u.w.shown = 4; u.w.enabled = false; await u.s.run('o1', 'test'); u.w.enabled = true;
  await u.s.sendNotes(undefined, true); u.jobs[0].status = 'DONE'; await u.s.sendNotes(undefined, true); assert.equal(u.last().clientNote.sent, true);
  await u.s.sendNotes(undefined, true); assert.equal(u.jobs.length, 1);
});
