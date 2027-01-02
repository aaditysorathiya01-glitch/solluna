// A date Flipkart does not offer yet (2 Jan 2027): the files already asked for are not asked for again, and it does not try for ever.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
for (const k of ['JWT_SECRET', 'DATABASE_URL']) process.env[k] ??= 'test-only-not-a-secret-test-only-value';
const { FlipkartReportsService } = createRequire(import.meta.url)('../dist/apps/api/src/portal/flipkart-reports.service.js');
test('stock reports: one file asked for once, a refused day later again, given up after some days', async () => {
  const day = (n) => new Date(Date.now() - n * 86_400_000).toISOString().slice(0, 10);
  const row = { id: 'f', organizationId: 'o', purpose: 'STOCK', period: 'p', status: 'REQUEST', files: [{ kind: 'ORDERS', from: day(20), to: day(2) }, { kind: 'ORDERS', from: day(1), to: day(1) }], error: null };
  const asked = [], told = []; let refused = day(1);
  const s = Object.assign(Object.create(FlipkartReportsService.prototype), {
    db: { reportFetch: { findUniqueOrThrow: async () => structuredClone(row), update: async ({ data }) => Object.assign(row, structuredClone(data)) } }, audit: { log: async () => {} },
    bot: { openPage: async () => ({ holder: { page: {} }, close: async () => {} }), flipkartLogin: async () => {} },
    request: async (_p, f) => { if (refused && f.to === day(1)) throw new Error(`Flipkart does not allow ${refused} for this report`); asked.push(f.to); }, stockGap: async (...a) => { told.push(a); },
  });
  await assert.rejects(s.run('f')); await assert.rejects(s.run('f'));
  assert.deepEqual([asked, row.status, told.length], [[day(2)], 'REQUEST', 0]); assert.ok(row.nextAt - Date.now() > 3.9 * 3_600_000);
  refused = day(6); await assert.rejects(s.run('f')); assert.deepEqual([row.status, told], ['FAILED', [['o', 'p', null]]]);
  row.status = 'REQUEST'; refused = null; await s.run('f'); assert.deepEqual([asked, row.status], [[day(2), day(1)], 'WAITING']);
});
