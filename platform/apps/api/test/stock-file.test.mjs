// Listing file stock update: which SKU gets which number.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
process.env.JWT_SECRET ??= 'x'.repeat(40); process.env.DATA_ENCRYPTION_KEY ??= 'a'.repeat(40);
const { FlipkartStockFileService } = createRequire(import.meta.url)('../dist/apps/api/src/portal/flipkart-stock-file.service.js');
const all = [['1L - 1', 1], ['1L X 3 - 1', 3], ['500ML - 1', 1], ['500ML - 2', 1, 'FBF'], ['500ML - 3', 1], ['2L - 1', 1]].map(([sku, pack, profile]) => ({ sku, pack, listingId: `L-${sku}`, profile: profile ?? 'NON_FBF' }));
const stock = {
  active: async () => all, savedItems: async () => new Map(), entry: (_, sku) => ({ item: sku.split(' ')[0], packQty: all.find((a) => a.sku === sku).pack }),
  counts: async (_p, _a, ls) => new Map(ls.map((l) => [l.listingId, { units: 0, places: l.sku === '500ML - 3' ? 2 : 1 }])),
};
const run = async (input) => { const s = Object.assign(Object.create(FlipkartStockFileService.prototype), { stock }); const w = await s.wanted(null, {}, 'o', input); return { set: w.map((x) => [x.sku, x.units]), left: Object.keys(input.left) }; };
const items = [{ item: '1L', units: 20 }, { item: '500ML', units: 0 }];

test('dashboard: packs get what the units can make; other items, FBF and several locations stay', async () => {
  assert.deepEqual(await run({ items, packs: true }), { set: [['1L - 1', 20], ['1L X 3 - 1', 6], ['500ML - 1', 0]], left: ['500ML - 2', '500ML - 3'] });
});
test('owner: every SKU gets exactly the number given', async () => {
  assert.deepEqual((await run({ items: [{ item: '1L', units: 1000 }] })).set, [['1L - 1', 1000], ['1L X 3 - 1', 1000]]);
});
