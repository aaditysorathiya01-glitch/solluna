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

test('filling from the dashboard: only SKUs at 0, a pack too big stays, the rest is counted for the card', async () => {
  const s = Object.assign(Object.create(FlipkartStockFileService.prototype), { stock: { ...stock, counts: async (_p, _a, ls) => new Map(ls.map((l) => [l.listingId, { units: l.sku === '500ML - 1' ? 7 : 0, places: 1 }])) } });
  const input = { items: [{ item: '1L', units: 2, onlyEmpty: true }, { item: '500ML', units: 9, onlyEmpty: true }], packs: true };
  const w = await s.wanted(null, {}, 'o', input);
  assert.deepEqual(w.map((x) => [x.sku, x.units]), [['1L - 1', 2], ['500ML - 3', 9]]);
  assert.deepEqual([input.left['1L X 3 - 1'], input.kept, input.skip], ['the pack is bigger than the units in hand', { '500ML': { units: 7, skus: 1 } }, ['500ML']]);
});
test('buttons pressed one after the other share one file; a file on its way is waited for; an item is never in two', async () => {
  const runs = [], late = [];
  const db = { portalRun: { findMany: async () => runs.filter((r) => r.status === 'RUNNING').map((r) => structuredClone(r)), create: async ({ data }) => { const r = { id: `r${runs.length}`, createdAt: new Date(), ...data }; runs.push(r); return r; }, update: async ({ where, data }) => Object.assign(runs.find((r) => r.id === where.id), data), findUniqueOrThrow: async ({ where }) => runs.find((r) => r.id === where.id), findFirst: async () => runs[0] } };
  const s = new FlipkartStockFileService(db, { log: async () => {} }, {}, { configured: true }, { ownerActions: new Map() }, {}, { items: async () => ['A', 'B', 'C', 'D'] }, {}, {});
  s.later = (id, _o, ms) => { late.push([id, ms]); };
  const fill = (item) => s.start('o', [{ item, units: 5, onlyEmpty: true }], { from: 'CLIENT', packs: true, join: true });
  assert.match(await fill('A'), /^Started/); assert.match(await fill('B'), /^Started/); assert.match(await fill('A'), /^Already running for A/);
  assert.deepEqual([runs.length, runs[0].input.items.map((i) => i.item)], [1, ['A', 'B']]);
  runs[0].input.askedAt = 1; assert.match(await fill('C'), /^Started/); assert.equal(runs.length, 2);
  assert.match(await s.start('o', [{ item: 'D', units: 5 }]), /^Not started: a listing file update is already running/);
  late.length = 0; await s.step('r1', 'o'); assert.deepEqual(late, [['r1', 30_000]], 'the second file waits for the first');
});

test('dashboard: more than the units in hand goes to the bot as asked (owner, 1 Jan 2027)', async () => {
  const rows = [{ id: 'a', item: '1L', balance: 60, openingSetAt: new Date() }], asked = [], saved = [];
  const s = Object.assign(Object.create(FlipkartStockFileService.prototype), { db: { stockItem: { findMany: async () => rows, update: async ({ data }) => saved.push(data) } }, ent: { context: async () => ({}), check: async () => ({ allowed: true }) }, start: async (_o, items, o) => { asked.push(items, o.packs); return 'Started'; } });
  await s.fromDashboard({ id: 'u', organizationId: 'o' }, { items: [{ id: 'a', units: 1000 }] });
  assert.deepEqual([asked, saved], [[[{ item: '1L', units: 1000 }], true], [{ keepZeroBalance: null }]]);
  await assert.rejects(s.fromDashboard({ id: 'u', organizationId: 'o' }, { items: [{ id: 'a', units: 100_001 }] }), /whole number/);
});
