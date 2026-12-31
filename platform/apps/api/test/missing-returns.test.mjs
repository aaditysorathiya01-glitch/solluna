// Returned, but the goods never came back (29 Dec 2026): saved data only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
for (const k of ['JWT_SECRET', 'DATABASE_URL']) process.env[k] ??= 'test-only-not-a-secret-test-only-value';
const require = createRequire(import.meta.url);
const { missingReturns, readSince } = require('../dist/apps/api/src/stock/missing-returns.js');
const { MissingReturnsService } = require('../dist/apps/api/src/stock/missing-returns.service.js');
const now = new Date(), ago = (d) => new Date(now.getTime() - d * 86_400_000);
const order = (ref, d) => ({ ref, item: 'A', sku: 'A - 1', units: -1, orderId: `OD${ref}`, at: ago(d) });
const st = (o) => new Map(Object.entries(o).map(([k, [status, d]]) => [k, { status, asOf: ago(d) }]));
const run = (orders, status, o = {}) => missingReturns({ orders, status: st(status), back: new Set(), since: ago(100), lastCheck: now, ...o }).map((r) => [r.ref, r.ask]);

test('late, still coming, back already, before the checks began', () => {
  assert.deepEqual(run([order('1', 70), order('2', 30), order('3', 70), order('4', 120), order('5', 70)], { 1: ['RETURNED', 20], 2: ['RETURNED', 20], 3: ['RETURNED', 20], 4: ['RETURNED', 20], 5: ['DELIVERED', 20] }, { back: new Set(['3']) }), [['1', true], ['2', false]]);
  assert.deepEqual(run([order('1', 70)], { 1: ['RETURNED', 2] }), [['1', false]], 'the report is only 2 days old: Flipkart may still add it');
  assert.deepEqual(run([order('1', 70), order('2', 30)], { 1: ['RETURN_REQUESTED', 20], 2: ['RETURN_REQUESTED', 20] }), [['1', true]], 'an open return shows only when it is late');
  assert.deepEqual(run([order('1', 70)], { 1: ['RETURNED', 20] }, { lastCheck: ago(15) }), [['1', false]], 'days count to the last check, not to today');
  assert.deepEqual(run([order('1', 70)], {}), []); assert.deepEqual(run([order('1', 70)], { 1: ['RETURNED', 20] }, { since: null }), []);
});
test('a break in the checks longer than 30 days starts the list again', () => {
  assert.equal(readSince([]), null);
  assert.deepEqual(readSince([ago(1), ago(80), ago(60)]), ago(1));
  assert.deepEqual(readSince([ago(0), ago(20), ago(45)]), ago(45));
});
test('the owner is told once, on the check on which an order becomes late; a final report after the temporary one does not repeat it', async () => {
  const alerts = [], stock = { returnsCheckedListeners: [] }, line = (id) => ({ id, st: 'RETURNED' });
  let last = ago(0), months = [];
  const db = {
    portalRun: { findMany: async () => [ago(90), ago(65), ago(40), ago(20), last].map((createdAt) => ({ createdAt })) },
    stockMove: { findMany: async ({ where }) => (where.kind === 'ORDER_OUT' ? [{ ...order('1', 60.5), note: 'order OD1' }, { ...order('2', 80), note: 'order OD2' }] : []) },
    ordersPl: { findMany: async () => months.map((m, id) => ({ ...m, id })), findUnique: async ({ where }) => months[where.id] }, spfClaim: { findMany: async () => [] }, ownerMessage: { create: async ({ data }) => { alerts.push(data.body); } },
  };
  const month = (d) => ({ periodMonth: new Date('2026-11-01'), createdAt: ago(d), lines: [line('1'), line('2')] });
  const s = new MissingReturnsService(db, {}, {}, { context: async () => ({}), check: () => ({ allowed: true }) }, stock, { ownerActions: new Map() });
  s.onModuleInit(); const check = (before) => stock.returnsCheckedListeners[0]('o', before);
  months = [month(12)];
  await check(null); assert.equal(alerts.length, 0);
  await check(ago(1)); assert.equal(alerts.length, 1); assert.match(alerts[0], /1 order\(s\).*OD1/s); assert.doesNotMatch(alerts[0], /OD2/);
  last = now; await check(ago(0.2)); assert.equal(alerts.length, 1, 'not again at the next check');
  months = [month(5.5), month(20)]; await check(ago(1)); assert.doesNotMatch(alerts.at(-1), /OD2/, 'known since the first report');
  months = [month(5.5)]; await check(ago(1)); assert.match(alerts.at(-1), /OD2/, 'first seen as returned 5 days ago');
  assert.match(await s.text('o', true), /60\+ days since the order was sent: 2\./);
});
