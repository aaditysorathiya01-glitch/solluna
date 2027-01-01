import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
const { setStock, Xls, listingSheet } = createRequire(import.meta.url)('../dist/apps/api/src/portal/xls-cells.js');
const file = readFileSync(new URL('./fixtures/listing.xls', import.meta.url));
const want = [{ sku: '1L - 1', listingId: 'LST1', units: 1000 }, { sku: '1L X 3 - 1', listingId: 'LST2', units: 1000 }];

test('only the asked stock cells change, the file keeps its size and stays .xls', () => {
  const r = setStock(file, want);
  assert.deepEqual(r.before, { '1L - 1': 0, '1L X 3 - 1': 5 });
  assert.equal(r.file.length, file.length);
  const x = new Xls(r.file), l = listingSheet(x);
  assert.deepEqual([1, 2, 3].map((n) => l.sheet.rows.get(n).get(l.stock).v), [1000, 1000, 7]);
  assert.equal(l.sheet.rows.get(1).get(0).v, 'दर्पण A');
});
test('a listing that is not in the file, or has another ID, stops everything', () => {
  assert.throws(() => setStock(file, [...want, { sku: '2L - 1', listingId: 'LST9', units: 1 }]), /not in the file exactly once/);
  assert.throws(() => setStock(file, [{ sku: '1L - 1', listingId: 'LST3', units: 1 }]), /not in the file exactly once/);
});
test('an empty stock cell (Flipkart leaves it empty at 0) is filled, and the rest stays', () => {
  const f = readFileSync(new URL('./fixtures/listing-empty.xls', import.meta.url));
  const r = setStock(f, Array.from({ length: 40 }, (_, i) => ({ sku: `1L - ${i + 1}`, listingId: `LST${i + 1}`, units: 1000 })));
  const x = new Xls(r.file), l = listingSheet(x);
  assert.equal(r.before['1L - 1'], 0);
  assert.deepEqual([1, 40, 41].map((n) => l.sheet.rows.get(n).get(l.stock)?.v), [1000, 1000, undefined]);
  assert.equal(l.sheet.rows.get(41).get(1).v, '1L - 41');
});
test('another kind of file is refused', () => assert.throws(() => setStock(Buffer.from('PK'.padEnd(3000, 'x')), want), /not an \.xls/));
