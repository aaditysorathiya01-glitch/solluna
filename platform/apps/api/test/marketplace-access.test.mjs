// Least-privilege Amazon access per plan (27 Dec 2026).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
process.env.JWT_SECRET ??= 'test-only'; process.env.DATABASE_URL ??= 'postgres://unused';
const { FEATURES } = require('../dist/packages/permissions/src/features.js');
const { amazonAccess, accessDenied } = require('../dist/packages/permissions/src/marketplace-access.js');
const { accessGuide } = require('../dist/apps/api/src/chat/pipelines.js');
const plan = (p) => amazonAccess((k) => FEATURES[k].plans[p].enabled);
const level = (p, area) => plan(p).find((r) => r.area.startsWith(area))?.level ?? null;

test('each plan asks only for what its services use', () => {
  assert.deepEqual(['RESELLER', 'GROWTH', 'PREMIUM'].map((p) => level(p, 'Orders')), ['View', 'View & Edit', 'View & Edit']);
  assert.deepEqual(['RESELLER', 'GROWTH', 'PREMIUM'].map((p) => level(p, 'Advertising')), [null, 'View & Edit', 'View & Edit']);
  assert.deepEqual(['RESELLER', 'GROWTH', 'PREMIUM'].map((p) => level(p, 'Brand Analytics')), [null, null, 'View']);
  assert.deepEqual(['RESELLER', 'GROWTH', 'PREMIUM'].map((p) => level(p, 'Pricing')), [null, 'View', 'View']);
  assert.equal(level('RESELLER', 'Inventory'), 'View & Edit');
});
test('never bank, payment or user settings; a feature switched off in the plan drops its area', () => {
  for (const r of plan('PREMIUM')) assert.doesNotMatch(r.area, /bank|payment|payout|settlement|user|permission/i);
  assert.equal(amazonAccess((k) => k !== 'ADS_MANAGEMENT').some((r) => /Advertising/.test(r.area)), false);
  assert.deepEqual(amazonAccess(() => false), []);
});
test('the guide sent in chat carries the list; Flipkart has none', () => {
  const t = accessGuide('AMAZON', plan('RESELLER')).text;
  assert.match(t, /• Orders: View \(/); assert.doesNotMatch(t, /Advertising/);
  assert.doesNotMatch(accessGuide('FLIPKART').text, /•/);
});
test('only a refusal by Amazon counts as missing access', () => {
  assert.ok(accessDenied('Access Required\nContact your administrator')); assert.ok(accessDenied("You don't have the right permissions to view this page"));
  assert.equal(accessDenied('User permissions · Orders'), false);
});
test('bot: a refused page alerts the owner once a day, other pages never', async () => {
  const { PortalBotService } = require('../dist/apps/api/src/portal/portal-bot.service.js');
  const made = [];
  const db = { ownerMessage: { findFirst: async () => made[0] ?? null, create: async ({ data }) => { made.push(data); } } };
  const bot = new PortalBotService({}, {}, db);
  const page = (text) => ({ url: () => 'https://sellercentral.amazon.in/order-reports?x=1', locator: () => ({ innerText: async () => text }) });
  await bot.noteAccess('o1', page('Order reports'));
  assert.equal(made.length, 0);
  await bot.noteAccess('o1', page('Access Required')); await bot.noteAccess('o1', page('Access Required'));
  assert.equal(made.length, 1); assert.match(made[0].body, /\/order-reports\)/);
  await bot.noteAccess('o1', { url: () => '', locator: () => ({ innerText: async () => { throw new Error('closed'); } }) });
});
