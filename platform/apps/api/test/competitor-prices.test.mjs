// Competitor prices (1 Jan 2027): only what the page says, only Flipkart product links, and only news worth telling.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
for (const k of ['JWT_SECRET', 'DATABASE_URL']) process.env[k] ??= 'test-only-not-a-secret-test-only-value';
const require = createRequire(import.meta.url);
const { productUrl, pageFacts, isWall, competitorNews } = require('../dist/apps/api/src/portal/competitor-page.js');
const { CompetitorPricesService } = require('../dist/apps/api/src/portal/competitor-prices.service.js');

test('links: Flipkart product pages only, without tracking', () => {
  assert.equal(productUrl('https://www.flipkart.com/a-b/p/itm123?pid=ABC&lid=x&marketplace=FLIPKART'), 'https://www.flipkart.com/a-b/p/itm123?pid=ABC');
  assert.equal(productUrl('dl.flipkart.com/s/AbCd'), 'https://dl.flipkart.com/s/AbCd');
  for (const bad of ['https://seller.flipkart.com/p/itm1', 'https://flipkart.com.evil.in/p/itm1', 'https://www.flipkart.com/search?q=x', 'http://127.0.0.1/p/itm1', 'x', 'https://u:p@www.flipkart.com/p/itm1']) assert.equal(productUrl(bad), null, bad);
});
test('page: price and stock of the product itself, never of the products below it', () => {
  const ld = (o) => [JSON.stringify([{ '@type': 'BreadcrumbList' }]), JSON.stringify([{ '@type': 'Product', name: 'Glue  50 g', offers: { price: 199, availability: 'https://schema.org/InStock' }, aggregateRating: { ratingValue: 4.2 }, ...o }])];
  assert.deepEqual(pageFacts(ld(), 'Glue\nADD TO CART'), { title: 'Glue 50 g', price: 199, mrp: null, rating: 4.2, stock: true });
  assert.equal(pageFacts(ld(), 'Glue\nSold Out\nNotify me').stock, false);
  assert.equal(pageFacts(ld(), 'Glue\nBuy now\nSimilar products\nOther\nSold out').stock, true);
  assert.deepEqual(pageFacts(['{bad'], 'Glue ₹199', 'Glue'), { title: 'Glue', price: null, mrp: null, rating: null, stock: null }, 'a price in the text is not guessed');
  assert.deepEqual([isWall(429, ''), isWall(200, 'Are you a human?'), isWall(200, 'Glue')], [true, true, false]);
});
test('news: 5% moves, now cheaper than ours, sold out and back; nothing on the first day or for a small move', () => {
  const at = (d, price, stock = true) => ({ d, price, mrp: null, rating: null, stock });
  const w = (history, more = {}) => ({ id: 'x', product: '50G', mine: false, title: 'Rival', history, ...more }), own = w([at('1', 195), at('2', 195)], { mine: true });
  const news = (h, rows = []) => competitorNews([w(h), ...rows], '2');
  assert.deepEqual(news([at('2', 100)]), []); assert.deepEqual(news([at('1', 200), at('2', 198)]), []);
  assert.match(news([at('1', 200), at('2', 180)])[0], /₹200 → ₹180\.$/);
  assert.match(news([at('1', 196), at('2', 194)], [own])[0], /now cheaper than yours \(₹195\)/);
  assert.match(news([at('1', 200), at('2', null, false)])[0], /sold out/); assert.match(news([at('0', 200), at('1', null, false), at('2', 150)]).join(), /back in stock at ₹150.*₹200 → ₹150/);
  assert.deepEqual(news([at('0', 200), at('1', 100)]), [], 'not read today');
});
test('a run keeps one price a day, leaves an unreadable page as it was, and stops at a wall', async () => {
  const rows = ['a', 'b', 'c'].map((id) => ({ id, organizationId: 'o', product: 'P', url: id, mine: false, title: null, history: [], error: null })), runs = [], alerts = [];
  const db = { competitorWatch: { findMany: async () => rows.map((r) => ({ ...r })), updateMany: async ({ where, data }) => Object.assign(rows.find((r) => r.id === where.id), data) }, portalRun: { create: async ({ data }) => runs.push(data) }, ownerMessage: { create: async ({ data }) => alerts.push(data.body) } };
  const s = new CompetitorPricesService(db, {}, {}, {}, {}, {}); s.log = { log() {}, warn() {} };
  const ok = { title: 'T', price: 100, mrp: null, rating: null, stock: true };
  s.pages = async (_o, _u, each) => { await each(0, ok); await each(1, 'gone'); await each(2, { ...ok, price: null, stock: null }); };
  await s.run('o', 't'); await s.run('o', 't');
  assert.deepEqual([rows[0].history.length, rows[1].history.length, rows[1].error, rows[2].error, runs[0].status, runs[0].input.read], [1, 0, 'gone', 'Flipkart did not show a price', 'DONE', 1]);
  s.pages = async () => { throw new Error('Flipkart did not let the bot read the page (429)'); };
  await s.run('o', 't'); assert.deepEqual([runs[2].status, rows[0].history.length, alerts.length], ['FAILED', 1, 0]);
});
