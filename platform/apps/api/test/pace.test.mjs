import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { Pace } = require('../dist/apps/api/src/common/pace.js');
const { target, shares, keepBackup } = require('../dist/apps/api/src/chain/chain.service.js');
const { choose } = require('../dist/apps/api/src/chain/core.js');
const settle = () => new Promise((r) => setImmediate(r));
const GB = 1024 ** 3;

async function run(p, clock, sec) { for (let i = 0; i < sec; i++) { clock.t += 1000; p.step(); await settle(); } }
const make = (iso) => { const clock = { t: Date.parse(iso) }; const p = new Pace(() => clock.t, false); p.jobs = []; const add = p.every.bind(p); p.every = (ms, fn) => { add(ms, fn); clearInterval(p.timer); }; return { clock, p }; };

test('quiet: timers rest and run together on :00 and :30 only', async () => {
  const { clock, p } = make('2027-01-05T18:01:00Z');
  const at = [];
  p.every(2000, () => { at.push(new Date(clock.t).toISOString().slice(11, 19)); });
  await run(p, clock, 120);
  const busy = at.length; assert.ok(busy > 40, `busy ${busy}`);
  await run(p, clock, 3 * 3600);
  assert.deepEqual(at.slice(busy).filter((x) => x > '18:04'), ['18:30:00', '19:00:00', '19:30:00', '20:00:00', '20:30:00', '21:00:00']);
});

test('a request or a queued job wakes the timers at once; a job for later wakes them at its time', async () => {
  const { clock, p } = make('2027-01-05T18:01:00Z');
  let n = 0; p.every(2000, () => { n++; });
  await run(p, clock, 600); n = 0;
  p.afterWrite('AgentRun', 'create', { data: {} }, {}); await run(p, clock, 4); assert.ok(n >= 1);
  await run(p, clock, 600); n = 0;
  p.onWrite('SpfClaim', 'update', { data: { nextAt: new Date(clock.t + 300_000) } }); await run(p, clock, 298); assert.equal(n, 0); await run(p, clock, 3); assert.equal(n, 1);
  // Not work: rows that only make sure today's entry exists, clean-ups that match nothing, other tables.
  await run(p, clock, 200); n = 0;
  p.afterWrite('ReportFetch', 'upsert', { update: {} }, {}); p.afterWrite('AgentRun', 'updateMany', { data: {} }, { count: 0 }); p.afterWrite('AuditLog', 'create', {}, {});
  await run(p, clock, 10); assert.equal(n, 0);
});

test('a timer at work keeps the others awake, frozen starts nothing', async () => {
  const { clock, p } = make('2027-01-05T18:01:00Z');
  let free; let n = 0;
  p.every(60_000, () => new Promise((r) => { free = r; })); p.every(2000, () => { n++; });
  await run(p, clock, 600); assert.ok(p.working); const a = n; await run(p, clock, 20); assert.ok(n > a + 5);
  p.frozen = true; const b = n; await run(p, clock, 20); assert.equal(n, b); p.frozen = false; free();
});

test('a quiet day keeps Neon awake for less than its free share', async () => {
  const { clock, p } = make('2027-01-05T18:01:00Z');
  let last = 0; let awake = 0; p.every(2000, () => { last = clock.t; });
  await run(p, clock, 1);
  for (let i = 0; i < 86400; i++) { clock.t += 1000; p.step(); if (i % 60 === 0) await settle(); if (clock.t - last < 300_000) awake++; }
  assert.ok(awake / 3600 < 5, `${(awake / 3600).toFixed(1)} hours`); // 400 free hours a month = 13 a day
});

test('where to go: 85% rule, room on the other side, back to Neon in a new month', () => {
  const u = (hours, transfer = 0, size = 0.1) => ({ hours, transfer: transfer * GB, size: size * GB });
  assert.equal(target('NEON', { NEON: u(330) }, ['SUPABASE', 'AIVEN']), null);
  assert.equal(target('NEON', { NEON: u(341) }, ['SUPABASE', 'AIVEN']), 'SUPABASE');
  assert.equal(target('NEON', { NEON: u(341) }, ['AIVEN']), 'AIVEN');
  assert.equal(target('NEON', { NEON: u(341) }, []), null);
  assert.equal(target('NEON', { NEON: u(341, 0, 0.45), SUPABASE: u(0, 0, 0.45) }, ['SUPABASE', 'AIVEN']), 'AIVEN'); // too big for Supabase
  assert.equal(target('SUPABASE', { NEON: u(341), SUPABASE: u(20) }, ['NEON']), null);
  assert.equal(target('SUPABASE', { NEON: u(0), SUPABASE: u(20) }, ['NEON']), 'NEON');
  assert.equal(target('NEON', { NEON: u(10) }, ['SUPABASE']), null);
  assert.ok(shares('NEON', u(200)).monthly === 0.5);
});

test('start never picks an empty or old database', () => {
  const db = (provider) => ({ provider, url: '' }); const now = Date.now();
  const up = (p, x = {}) => ({ db: db(p), up: true, ...x }); const down = (p) => ({ db: db(p), up: false, error: 'x' });
  assert.ok('wait' in choose([down('NEON'), up('SUPABASE')]));
  assert.equal(choose([up('NEON', { hasData: true }), up('SUPABASE')]).use.provider, 'NEON');
  assert.ok('wait' in choose([up('NEON'), up('SUPABASE')]));
  const st = (epoch, main, since = null) => ({ state: { epoch, main, syncedAt: new Date(now), mainDownSince: since && new Date(now - since) }, role: { epoch, role: 'COPY' } });
  assert.ok('wait' in choose([down('NEON'), up('SUPABASE', st(1, 'NEON', 60_000))], now));
  assert.equal(choose([down('NEON'), up('SUPABASE', st(1, 'NEON', 301_000))], now).promote.provider, 'SUPABASE');
  // Neon is back with the old number: not main any more, also when Supabase is away for a moment.
  const old = up('NEON', { role: { epoch: 1, role: 'MAIN' }, hasData: true });
  assert.equal(choose([old, up('SUPABASE', { role: { epoch: 2, role: 'MAIN' } })]).use.provider, 'SUPABASE');
  assert.ok('wait' in choose([old, down('SUPABASE'), up('AIVEN', { role: { epoch: 2, role: 'OLD' } })]));
});

test('backups kept: 14 days and 8 Sundays', () => {
  const days = Array.from({ length: 100 }, (_, i) => new Date(Date.UTC(2027, 0, 1 + i)).toISOString().slice(0, 10));
  assert.equal(days.filter((d) => keepBackup(d, days)).length, 20);
});
