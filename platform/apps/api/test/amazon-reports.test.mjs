// Amazon CA files bot: which month a Seller Fee Invoice belongs to, and the files fetched for a month.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { invoiceMonth, amazonFilesFor } = require('../dist/apps/api/src/portal/amazon-ca-files.js');

test('fee invoice month is read in IST from Amazon end dates', () => {
  assert.equal(invoiceMonth('Mon Nov 30 17:30:00 UTC 2026'), '2026-11'); // 23:00 IST, still November
  assert.equal(invoiceMonth('Mon Nov 30 18:30:00 UTC 2026'), '2026-12'); // midnight IST
  assert.equal(invoiceMonth('Sun Nov 01 07:38:56 UTC 2026'), '2026-11');
  assert.equal(invoiceMonth('Thu Jan 1 05:00:00 UTC 2026'), '2026-01');
  assert.equal(invoiceMonth('garbage'), null);
  assert.equal(invoiceMonth('Mon Foo 30 17:30:00 UTC 2026'), null);
});

test('a month needs MTR B2B, MTR B2C and the fee invoices, whole month', () => {
  assert.deepEqual(amazonFilesFor('2026-02'), [
    { kind: 'MTR_B2B', from: '2026-02-01', to: '2026-02-28' },
    { kind: 'MTR_B2C', from: '2026-02-01', to: '2026-02-28' },
    { kind: 'FEE_INVOICE', from: '2026-02-01', to: '2026-02-28' },
  ]);
});
