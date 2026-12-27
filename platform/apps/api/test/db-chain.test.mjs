// The database chain on three real Postgres servers and a stand-in for R2. Needs the Postgres server binaries (PG_BIN) and root or a postgres user.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { chmodSync, mkdtempSync, writeFileSync, mkdirSync, cpSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const pg = require('pg');
const platform = resolve(import.meta.dirname, '../../..');
const BIN = process.env.PG_BIN ?? '/usr/lib/postgresql/16/bin';
const dir = mkdtempSync(join(tmpdir(), 'chain-')); chmodSync(dir, 0o777);
const PORTS = { NEON: 5441, SUPABASE: 5442, AIVEN: 5443 };
const url = (p) => `postgresql://solluna:solluna@localhost:${PORTS[p]}/solluna?sslmode=disable`;
const asPg = (cmd) => execFileSync('su', ['postgres', '-s', '/bin/bash', '-c', cmd], { stdio: ['ignore', 'pipe', 'pipe'] });
const pgUp = (p) => asPg(`${BIN}/pg_ctl -D ${dir}/${p} -o '-p ${PORTS[p]} -k ${dir}' -l ${dir}/${p}.log -w start`);
const pgDown = (p) => asPg(`${BIN}/pg_ctl -D ${dir}/${p} -m immediate -w stop`);
const sql = async (p, text, args) => { const c = new pg.Client({ connectionString: url(p).replace('?sslmode=disable', '') }); await c.connect(); try { return (await c.query(text, args)).rows; } finally { await c.end(); } };
const wait = async (what, ok, ms = 60_000) => { for (const end = Date.now() + ms; Date.now() < end;) { if (await ok().catch(() => false)) return; await new Promise((r) => setTimeout(r, 300)); } throw new Error(`timeout: ${what}`); };

const objects = new Map();
let r2;
const env = { ...process.env, NEON_DATABASE_URL: url('NEON'), SUPABASE_DATABASE_URL: url('SUPABASE'), AIVEN_DATABASE_URL: url('AIVEN'), PLATFORM_DIR: platform, DATA_ENCRYPTION_KEY: 'chain-test-key-chain-test-key-123', R2_ACCESS_KEY_ID: 'id', R2_SECRET_ACCESS_KEY: 'sec', R2_BUCKET: 'b', R2_ENDPOINT: 'http://127.0.0.1:5450' };
Object.assign(process.env, env);
const core = require('../dist/apps/api/src/chain/core.js');
const { prepare } = require('../dist/apps/api/src/chain/start.js');
const bk = require('../dist/apps/api/src/chain/backup.js');
const { r2FromEnv } = require('../dist/apps/api/src/chain/r2.js');
const dbs = () => core.configured(env);
const one = (p) => dbs().find((d) => d.provider === p);
const pair = (a, b, fn) => core.withDb(one(a), (x) => core.withDb(one(b), (y) => fn(x, y)));
// The usage counter of the last minute travels with the next round, so it is left out here.
const print = async (p) => { const { _db_meter, ...f } = await core.withDb(one(p), core.fingerprint); return f; };
const same = async (a, b) => assert.deepEqual(await print(a), await print(b));
const links = async (p) => (await sql(p, `SELECT count(*)::int AS n FROM pg_constraint WHERE contype = 'f'`))[0].n;
const role = async (p) => (await sql(p, 'SELECT epoch, role FROM "_db_role"'))[0];

const defaults = (p) => sql(p, `ALTER TABLE "Organization" ALTER "contactEmail" SET DEFAULT 'x@example.com', ALTER "contactPhone" SET DEFAULT '0'`);

let allLinks = 0;
let app; let port = 4950; let out = '';
async function startApp(extra = {}) {
  const { main, epoch } = await prepare(dbs(), { waitMs: 1000, stepMs: 200 });
  out = '';
  app = spawn('node', ['apps/api/dist/apps/api/src/main.js'], { cwd: platform, env: { ...env, DATABASE_URL: main.url, DB_MAIN: main.provider, DB_EPOCH: String(epoch), PORT: String(++port), JWT_SECRET: 'chain-secret-chain-secret-chain-1', DB_SYNC_MS: '500', DB_QUIET_MS: '0', DB_DOWN_MS: '1500', REPORT_CYCLE: 'off', SWEEP_INTERVAL_MS: '0', ...extra } });
  app.stdout.on('data', (d) => { out += d; }); app.stderr.on('data', (d) => { out += d; });
  app.gone = new Promise((r) => app.on('exit', r));
  await wait('app start', async () => (await fetch(`http://127.0.0.1:${port}/api/health`)).ok);
  return main.provider;
}
const stopApp = async () => { app?.kill('SIGKILL'); await app?.gone; app = undefined; };
const signup = (n) => fetch(`http://127.0.0.1:${port}/api/inquiries`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ n }) });

before(async () => {
  for (const p of Object.keys(PORTS)) {
    asPg(`${BIN}/initdb -D ${dir}/${p} -U postgres -A trust >/dev/null`); pgUp(p);
    asPg(`${BIN}/psql -h ${dir} -p ${PORTS[p]} -U postgres -c "CREATE ROLE solluna LOGIN PASSWORD 'solluna'" -c "CREATE DATABASE solluna OWNER solluna"`);
  }
  await sql('SUPABASE', 'SELECT 1');
  r2 = createServer(async (req, res) => {
    const u = new URL(req.url, 'http://x'); const key = decodeURIComponent(u.pathname.slice(3)); const parts = []; for await (const d of req) parts.push(d);
    if (!/^AWS4-HMAC-SHA256 Credential=id\//.test(req.headers.authorization ?? '')) return res.writeHead(403).end();
    if (req.method === 'PUT') { objects.set(key, Buffer.concat(parts)); return res.end(); }
    if (req.method === 'DELETE') { objects.delete(key); return res.writeHead(204).end(); }
    if (u.searchParams.has('list-type')) return res.end(`<L>${[...objects].filter(([k]) => k.startsWith(u.searchParams.get('prefix'))).map(([k, v]) => `<Contents><Key>${k}</Key><Size>${v.length}</Size></Contents>`).join('')}</L>`);
    return objects.has(key) ? res.end(objects.get(key)) : res.writeHead(404).end();
  }).listen(5450);
  // The database as it is today: tables and data, nothing of the chain.
  execFileSync('npx', ['prisma', 'migrate', 'deploy', '--schema', 'apps/api/prisma/schema.prisma'], { cwd: platform, env: { ...env, DATABASE_URL: url('NEON') }, stdio: 'pipe' });
  execFileSync('npx', ['tsx', 'apps/api/prisma/seed-plans.ts'], { cwd: platform, env: { ...env, DATABASE_URL: url('NEON'), ADMIN_EMAIL: 'a@example.com', ADMIN_PASSWORD: 'Admin-pass-1234' }, stdio: 'pipe' });
await defaults('NEON');
  await sql('NEON', `INSERT INTO "Organization" (id, "legalName", "updatedAt") VALUES ('o1', 'Ünï "q" \\ , (x) {y}', now())`);
  await sql('NEON', `INSERT INTO "FileBlob" (id, data, "createdAt") VALUES ('f1', $1, now() - interval '30 days'), ('f2', '\\x', now())`, [Buffer.from(Array.from({ length: 300_000 }, (_, i) => i % 256))]);
  await sql('NEON', `INSERT INTO "PortalRun" (id, "organizationId", kind, status, input, filled, "updatedAt") VALUES ('p1', 'o1', 'X', 'DONE', 'null', NULL, now()), ('p2', 'o1', 'X', 'DONE', '{"a":[1.10,"\\n\\"x"]}', 'null', now())`);
});
after(async () => { await stopApp(); r2?.close(); for (const p of Object.keys(PORTS)) try { pgDown(p); } catch { /* already down */ } rmSync(dir, { recursive: true, force: true }); });

test('first start: Neon is main, the others get their tables; full copies are exact', async () => {
  pgDown('NEON');
  await assert.rejects(prepare(dbs(), { waitMs: 500, stepMs: 200 }), /cannot be reached/); // never on the empty ones
  pgUp('NEON');
  const r = await prepare(dbs(), { waitMs: 500 }); allLinks = await links('NEON'); assert.ok(allLinks > 10);
  assert.equal(r.main.provider, 'NEON'); assert.equal(r.epoch, 1);
  await defaults('SUPABASE'); await defaults('AIVEN');
  for (const p of ['SUPABASE', 'AIVEN']) { assert.equal(await pair('NEON', p, (m, c) => core.follow(m, c, 1)), 'SEED'); await pair('NEON', p, (m, c) => core.seed(m, c, 1, 'NEON')); await same('NEON', p); }
  assert.deepEqual(await sql('SUPABASE', `SELECT input::text, filled::text FROM "PortalRun" ORDER BY id`), [{ input: 'null', filled: null }, { input: '{"a": [1.10, "\\n\\"x"]}', filled: 'null' }]);
  assert.equal((await sql('SUPABASE', `SELECT count(*)::int AS n FROM pg_constraint WHERE contype = 'f'`))[0].n, 0);
});

test('changes arrive: insert, update, delete, swapped unique values, cascades, rollbacks and a transaction that ends late', async () => {
  const slow = new pg.Client({ connectionString: url('NEON').replace('?sslmode=disable', '') }); await slow.connect();
  await slow.query(`BEGIN; INSERT INTO "Organization" (id, "legalName", "updatedAt") VALUES ('late', 'late', now())`);
  await sql('NEON', `INSERT INTO "Organization" (id, "legalName", "updatedAt") SELECT 'n' || i, 'x', now() FROM generate_series(1, 700) i`);
  await sql('NEON', `BEGIN; INSERT INTO "Organization" (id, "legalName", "updatedAt") VALUES ('gone', 'x', now()); ROLLBACK`);
  await sql('NEON', `UPDATE "Organization" SET "legalName" = 'y' WHERE id = 'n5'; DELETE FROM "Organization" WHERE id = 'n6'; DELETE FROM "FileBlob" WHERE id = 'f2'`);
  await sql('NEON', `INSERT INTO "LabelAutoRun" (id, "organizationId", day, "updatedAt") VALUES ('l1', 'o1', 'A', now()), ('l2', 'o1', 'B', now())`);
  await pair('NEON', 'SUPABASE', (m, c) => core.follow(m, c, 1));
  await sql('NEON', `BEGIN; UPDATE "LabelAutoRun" SET day = 'T' WHERE id = 'l1'; UPDATE "LabelAutoRun" SET day = 'A' WHERE id = 'l2'; UPDATE "LabelAutoRun" SET day = 'B' WHERE id = 'l1'; COMMIT`);
  await pair('NEON', 'SUPABASE', (m, c) => core.follow(m, c, 1));
  assert.equal((await sql('SUPABASE', `SELECT 1 FROM "Organization" WHERE id = 'late'`)).length, 0);
  await slow.query('COMMIT'); await slow.end();
  await pair('NEON', 'SUPABASE', (m, c) => core.follow(m, c, 1)); await same('NEON', 'SUPABASE');
  assert.equal(await pair('NEON', 'SUPABASE', (m, c) => core.follow(m, c, 1)), 0);
  // Writers at the same time as the copy.
  let go = true; const writers = [1, 2, 3].map(async (w) => { for (let i = 0; go; i++) await sql('NEON', `INSERT INTO "Organization" (id, "legalName", "updatedAt") VALUES ('w${w}-${i}', 'w', now()) `); });
  for (let i = 0; i < 15; i++) await pair('NEON', 'SUPABASE', (m, c) => core.follow(m, c, 1));
  go = false; await Promise.all(writers);
  await pair('NEON', 'SUPABASE', (m, c) => core.follow(m, c, 1)); await same('NEON', 'SUPABASE');
  assert.ok((await sql('SUPABASE', `SELECT count(*)::int AS n FROM "Organization" WHERE id LIKE 'w%'`))[0].n > 20);
});

test('backup: encrypted, checked, restores into an empty database; a damaged one is noticed', async () => {
  const store = r2FromEnv(env);
  const m = await core.withDb(one('SUPABASE'), (c) => bk.backup(c, store, '2027-01-05'));
  assert.ok(![...objects.values()].some((b) => b.includes('legalName') || b.includes('"Organization"')));
  await bk.checkBackup(store, '2027-01-05');
  asPg(`${BIN}/psql -h ${dir} -p ${PORTS.AIVEN} -U postgres -c "CREATE DATABASE restored OWNER solluna"`);
  const empty = { provider: 'AIVEN', url: url('AIVEN').replace('/solluna?', '/restored?') };
  execFileSync('npx', ['prisma', 'migrate', 'deploy', '--schema', 'apps/api/prisma/schema.prisma'], { cwd: platform, env: { ...env, DATABASE_URL: empty.url }, stdio: 'pipe' });
  await core.withDb(empty, (c) => bk.restore(store, '2027-01-05', c));
  assert.deepEqual(await core.withDb(empty, core.fingerprint), m.tables);
  await assert.rejects(core.withDb(empty, (c) => bk.restore(store, '2027-01-05', c)), /already holds data/);
  const k = 'backups/2027-01-05/part-00000'; const good = objects.get(k); const bad = Buffer.from(good); bad[50] ^= 1; objects.set(k, bad);
  await assert.rejects(bk.checkBackup(store, '2027-01-05')); objects.set(k, good);
});

test('the running app: copies by itself, moves at the limit without losing a row, old main stays as a copy', async () => {
  assert.equal(await startApp({ DB_SHIFT_ANY_HOUR: 'on', NEON_LIMIT_HOURS: '1' }), 'NEON');
  await wait('copies', async () => /AIVEN: full copy done/.test(out) || (await sql('AIVEN', 'SELECT 1 FROM "_sync_state"')).length > 0);
  await wait('meter', async () => (await sql('NEON', 'SELECT 1 FROM "_db_meter"')).length > 0);
  assert.ok(app.exitCode === null);
  await sql('NEON', `UPDATE "_db_meter" SET "awakeSec" = 3500`); await sql('NEON', `INSERT INTO "Organization" (id, "legalName", "updatedAt") VALUES ('last-minute', 'x', now())`);
  await fetch(`http://127.0.0.1:${port}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"email":"a@example.com","password":"Admin-pass-1234"}' });
  await Promise.race([app.gone, new Promise((_, no) => setTimeout(() => no(new Error(`no move:\n${out.slice(-3000)}`)), 60_000))]);
  assert.match(out, /shift to SUPABASE: done/);
  assert.deepEqual(await role('SUPABASE'), { epoch: 2, role: 'MAIN' }); assert.deepEqual(await role('NEON'), { epoch: 2, role: 'COPY' }); assert.deepEqual(await role('AIVEN'), { epoch: 2, role: 'COPY' });
  await same('NEON', 'SUPABASE'); await same('NEON', 'AIVEN');
  assert.equal((await sql('SUPABASE', `SELECT 1 FROM "Organization" WHERE id = 'last-minute'`)).length, 1);
  assert.equal(await startApp({ NEON_LIMIT_HOURS: '1' }), 'SUPABASE');
  assert.equal(await links('SUPABASE'), allLinks); assert.equal(await links('NEON'), 0);
  await stopApp();
});

test('a difference between the databases stops the move', async () => {
  await sql('AIVEN', `UPDATE "Organization" SET "legalName" = 'tampered' WHERE id = 'n9'`);
  await startApp({ DB_SHIFT_ANY_HOUR: 'on', SUPABASE_LIMIT_SIZE_GB: '0.0001', NEON_LIMIT_SIZE_GB: '0.0001' });
  await fetch(`http://127.0.0.1:${port}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"email":"a@example.com","password":"Admin-pass-1234"}' });
  await wait('stopped', async () => /shift to AIVEN: stopped: Organization differ/.test(out));
  assert.equal(app.exitCode, null); assert.equal((await role('SUPABASE')).role, 'MAIN');
  await wait('fresh copy', async () => /AIVEN: full copy done/.test(out), 30_000).catch(() => { throw new Error(out.slice(-2500)); });
  await stopApp(); await same('SUPABASE', 'AIVEN');
});

test('sudden loss: the newest copy takes over, open bot jobs wait, the old main never leads again and its lost rows are saved', async () => {
  assert.equal(await startApp(), 'SUPABASE');
  await sql('SUPABASE', `INSERT INTO "PortalRun" (id, "organizationId", kind, status, input, "updatedAt") VALUES ('busy', 'o1', 'X', 'RUNNING', '{}', now())`);
  await pair('SUPABASE', 'AIVEN', (m, c) => core.follow(m, c, 2));
  await stopApp();
  await sql('SUPABASE', `INSERT INTO "Organization" (id, "legalName", "updatedAt") VALUES ('never-copied', 'x', now())`);
  pgDown('SUPABASE');
  await assert.rejects(prepare(dbs(), { waitMs: 300, stepMs: 200 }), /SUPABASE cannot be reached/); // not before 5 minutes
  await sql('AIVEN', `UPDATE "_sync_state" SET "mainDownSince" = now() - interval '6 minutes'`);
  assert.equal(await startApp(), 'AIVEN');
  assert.equal((await role('AIVEN')).epoch, 3);
  assert.match((await sql('AIVEN', `SELECT status || ' ' || error AS s FROM "PortalRun" WHERE id = 'busy'`))[0].s, /^FAILED Stopped: the database moved/);
  await stopApp(); pgUp('SUPABASE');
  assert.equal(await startApp(), 'AIVEN');
  assert.equal((await role('SUPABASE')).role, 'OLD');
  await sql('AIVEN', `INSERT INTO "Organization" (id, "legalName", "updatedAt") VALUES ('after', 'x', now())`);
  await fetch(`http://127.0.0.1:${port}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"email":"a@example.com","password":"Admin-pass-1234"}' });
  await wait('old one follows', async () => (await role('SUPABASE')).role === 'COPY').catch(() => { throw new Error(out.slice(-2500)); });
  const saved = await sql('AIVEN', `SELECT tbl, pk, row FROM "_rescued" WHERE pk->>'id' = 'never-copied'`);
  assert.equal(saved.length, 1); assert.match(saved[0].row, /never-copied/);
  assert.ok([...objects.keys()].includes('backups/old-supabase-3/manifest'));
  await stopApp();
});

test('the main database dies while the site runs: the server restarts by itself on the copy', async () => {
  assert.equal(await startApp(), 'AIVEN');
  const login = () => fetch(`http://127.0.0.1:${port}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"email":"a@example.com","password":"Admin-pass-1234"}' });
  await login();
  await wait('copy ready', async () => (await sql('SUPABASE', `SELECT 1 FROM "_sync_state" WHERE epoch = 3 AND "syncedAt" > now() - interval '5 seconds'`)).length > 0);
  await new Promise((r) => setTimeout(r, 1500));
  pgDown('AIVEN'); const t = Date.now(); await login();
  await Promise.race([app.gone, new Promise((_, no) => setTimeout(() => no(new Error(out.slice(-2500))), 30_000))]);
  assert.ok(Date.now() - t > 1200);
  process.env.DB_DOWN_MS = '1500';
  assert.equal(await startApp(), 'SUPABASE'); assert.equal((await role('SUPABASE')).epoch, 4);
  assert.equal((await login()).status < 500, true);
  await stopApp();
});

test('old files move out only after they were read back, and open the same as before', async () => {
  const { PrismaService } = require('../dist/apps/api/src/common/prisma.service.js');
  const { ChainService } = require('../dist/apps/api/src/chain/chain.service.js');
  const { StorageService } = require('../dist/apps/api/src/documents/storage.service.js');
  Object.assign(process.env, { DATABASE_URL: url('SUPABASE'), DB_MAIN: 'SUPABASE', DB_EPOCH: '4' });
  const db = new PrismaService({ datasourceUrl: url('SUPABASE') }); await db.onModuleInit();
  const chain = new ChainService(db); const files = new StorageService(db);
  const before = await files.get('db:f1');
  chain.usage = { SUPABASE: { hours: 0, transfer: 0, size: 100 * 1024 ** 2 } }; await chain.moveFiles();
  assert.equal((await sql('SUPABASE', `SELECT length(data)::int AS n FROM "FileBlob" WHERE id = 'f1'`))[0].n, 300_000); // room left: stays
  chain.usage.SUPABASE.size = 300 * 1024 ** 2; await chain.moveFiles();
  assert.equal((await sql('SUPABASE', `SELECT length(data)::int AS n FROM "FileBlob" WHERE id = 'f1'`))[0].n, 0);
  assert.ok((await files.get('db:f1')).equals(before));
  await files.remove(['db:f1']); assert.equal(objects.has('files/f1'), false); await assert.rejects(files.get('db:f1'), /not found/i);
  await db.onModuleDestroy();
});
