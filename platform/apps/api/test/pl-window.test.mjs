// Profit report window: last 12 months, last month pending until the 20th (IST; owner, 9 Dec 2026).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { plWindow } = require('../dist/apps/api/src/reports/pl-window.js');

test('8 Dec 2026: Jan–Dec 2026 shown, November pending, backfill Oct back to Jan', () => {
  const w = plWindow(new Date('2026-12-08T06:00:00Z'));
  assert.equal(w.min, '2026-01-01');
  assert.equal(w.max, '2026-12-08');
  assert.equal(w.pending, '2026-11');
  assert.deepEqual([w.months[0], w.months.at(-1), w.months.length], ['2026-10', '2026-01', 10]);
});

test('20 Dec 2026 IST: November is due, nothing pending', () => {
  assert.equal(plWindow(new Date('2026-12-19T18:00:00Z')).pending, '2026-11'); // 23:30 IST on the 19th
  const w = plWindow(new Date('2026-12-19T19:00:00Z')); // 00:30 IST on the 20th
  assert.equal(w.pending, null);
  assert.equal(w.months[0], '2026-11');
});
