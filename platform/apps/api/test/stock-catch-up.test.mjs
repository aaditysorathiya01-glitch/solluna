// Stock after a break (27 Dec 2026): which reports are read, which orders count.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { gapFiles, readFrom, returnDays, shippedSince } = require('../dist/apps/api/src/stock/catch-up.js');
const last = new Date('2026-12-25T07:30:00Z'), now = new Date('2027-01-01T07:40:00Z');

test('a break asks for the Orders report, one file per month, to yesterday; a normal day asks for nothing', () => {
  assert.equal(gapFiles(null, now), null);
  assert.equal(gapFiles(new Date('2026-12-31T07:31:00Z'), now), null);
  assert.deepEqual(gapFiles(last, now), [{ kind: 'ORDERS', from: '2026-12-18', to: '2026-12-31' }]);
  assert.deepEqual(gapFiles(last, new Date('2027-01-03T07:40:00Z')).map((f) => [f.from, f.to]), [['2026-12-18', '2026-12-31'], ['2027-01-01', '2027-01-02']]);
  assert.equal(gapFiles(new Date('2026-01-01T00:00:00Z'), now)[0].from, '2026-11-10', 'at most 45 days back');
});
test('returns are read further back after a break', () => {
  assert.deepEqual([returnDays(null, now), returnDays(new Date('2026-12-31T10:30:00Z'), now), returnDays(last, now), returnDays(new Date('2026-10-01T00:00:00Z'), now)], [5, 5, 10, 30]);
});
const head = ['order_item_id', 'order_id', 'fulfilment_source', 'fulfilment_type', 'order_date', 'order_item_status', 'sku', 'quantity'];
const row = (id, date, st, type = 'NON_FBF', sent) => [`OI:43878053786891${id}`, `OD${id}`, 'seller', type, `${date} 10:00:00`, st, '"""SKU:A - 1"""', '2', ...(sent !== undefined ? [sent] : [])];

test('only orders that left the seller, never FBF, once per order item', () => {
  const { lines, ids } = shippedSince({ Orders: [head, row('0001', '2026-12-27', 'IN_TRANSIT'), row('0001', '2026-12-27', 'IN_TRANSIT'), row('0002', '2026-12-28', 'CANCELLED'), row('0003', '2026-12-31', 'READY_TO_SHIP'), row('0004', '2026-12-28', 'DELIVERED', 'FBF'), row('0005', '2026-12-28', 'RETURNED')] }, last);
  assert.deepEqual(lines.map((l) => l.ref.slice(-4)), ['0001', '0005']); assert.equal(ids.length, 5);
  assert.deepEqual([lines[0].ref, lines[0].sku, lines[0].qty, lines[0].movedAt.toISOString()], ['438780537868910001', 'A - 1', 2, '2026-12-27T04:30:00.000Z']);
});
test('with a dispatch date: orders sent before the last check are left alone', () => {
  const { lines } = shippedSince({ Orders: [[...head, 'dispatched_date'], row('0001', '2026-12-20', 'DELIVERED', 'NON_FBF', '2026-12-22 12:00:00'), row('0002', '2026-12-24', 'DELIVERED', 'NON_FBF', '2026-12-26 12:00:00'), row('0003', '2026-12-24', 'SHIPPED', 'NON_FBF', '')] }, last);
  assert.deepEqual(lines.map((l) => [l.ref.slice(-4), l.movedAt.toISOString().slice(0, 10)]), [['0002', '2026-12-26'], ['0003', '2026-12-24']]);
});
test('another file is refused', () => assert.throws(() => shippedSince({ Orders: [['a', 'b']] }, last), /not a Flipkart Orders report/));

test('a check that did not look back does not hide a break; once read, it is over', () => {
  const at = (d) => new Date(`2026-12-${d}T07:30:00Z`), jan = (d, since) => ({ at: new Date(`2027-01-0${d}T07:30:00Z`), since });
  assert.equal(readFrom([]), null);
  assert.deepEqual(readFrom([{ at: at(24) }, { at: at(25) }]), at(25));
  assert.deepEqual(readFrom([{ at: at(24) }, { at: at(25) }, jan(1), jan(2)]), at(25), 'the old version ran on 1 and 2 January');
  assert.deepEqual(readFrom([{ at: at(24) }, { at: at(25) }, jan(1), jan(2), jan(3, at(25).toISOString())]), jan(3).at);
  assert.deepEqual(readFrom([{ at: at(20) }, { at: at(25) }, jan(1, at(25).toISOString())]), at(20), 'the older break is still open');
});
