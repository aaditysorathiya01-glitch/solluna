import { execFileSync } from 'node:child_process';
import { readdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { attachFks, choose, configured, Db, ensureInternal, installTriggers, look, makeCopy, markBehind, promote, withDb } from './core';

/**
 * Run by start-preview.sh before the server: finds the main database, brings the tables of every reachable
 * database up to date and writes the chosen connection to DB_ENV_FILE (readable by this user only).
 * Exit 0 = start; anything else = Render tries again. It never starts on an empty or outdated database.
 */
const PLATFORM = process.env.PLATFORM_DIR ?? process.cwd();
const SCHEMA = resolve(PLATFORM, 'apps/api/prisma/schema.prisma');
const log = (m: string) => console.log(`[db] ${m}`);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const newest = () => readdirSync(resolve(PLATFORM, 'apps/api/prisma/migrations'), { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort().at(-1)!;

async function migrate(db: Db, isMain: boolean) {
  const done = await withDb(db, async (c) => {
    if (!(await c.query(`SELECT to_regclass('public._prisma_migrations') IS NOT NULL AS ok`)).rows[0].ok) return 'empty';
    return !!(await c.query('SELECT 1 FROM "_prisma_migrations" WHERE migration_name = $1 AND finished_at IS NOT NULL', [newest()])).rowCount;
  });
  if (done !== true) {
    if (!isMain && done !== 'empty') await withDb(db, async (c) => { await ensureInternal(c); await attachFks(c); });
    execFileSync('node', [resolve(PLATFORM, 'node_modules/prisma/build/index.js'), 'migrate', 'deploy', '--schema', SCHEMA], { env: { ...process.env, DATABASE_URL: db.url }, stdio: ['ignore', 'pipe', 'pipe'], timeout: 240_000 });
    log(`${db.provider}: tables updated`);
  }
}

export async function prepare(dbs: Db[], opts: { waitMs?: number; stepMs?: number } = {}): Promise<{ main: Db; epoch: number }> {
  const until = Date.now() + (opts.waitMs ?? 6 * 60_000);
  for (;;) {
    const seen = await Promise.all(dbs.map((d) => look(d)));
    const pick = choose(seen);
    if ('wait' in pick) {
      log(`waiting: ${pick.wait}`);
      // Remembered on the copies, because the server may be restarted while it waits.
      if (pick.epoch) for (const s of seen) if (s.up && s.state?.epoch === pick.epoch) await withDb(s.db, (c) => c.query('UPDATE "_sync_state" SET "mainDownSince" = coalesce("mainDownSince", now())')).catch(() => undefined);
      if (Date.now() > until) throw new Error(pick.wait);
      await sleep(opts.stepMs ?? 15_000);
      continue;
    }
    let main: Db;
    let epoch = pick.epoch;
    if ('promote' in pick) {
      main = pick.promote;
      const r = await withDb(main, (c) => promote(c, main.provider, epoch, { emergency: true, note: 'the earlier main database could not be reached' }));
      epoch = r.epoch;
      log(`${main.provider} is the main database now (${epoch})${r.bad.length ? `, ${r.bad.length} links to check` : ''}`);
      for (const s of seen) if (s.up && s.db !== main && s.role) await withDb(s.db, (c) => markBehind(c, epoch)).catch(() => undefined);
    } else main = pick.use;
    await migrate(main, true);
    await withDb(main, async (c) => {
      await ensureInternal(c);
      await c.query(`INSERT INTO "_db_role" (id, provider, epoch, role) VALUES (1, $1, $2, 'MAIN') ON CONFLICT (id) DO NOTHING`, [main.provider, epoch]);
      await installTriggers(c);
    });
    for (const s of seen) {
      if (!s.up || s.db.provider === main.provider) continue;
      // A copy that cannot be prepared never stops the site; it is tried again at the next start.
      try {
        if (s.role?.role === 'MAIN') { await withDb(s.db, (c) => markBehind(c, epoch)); continue; } // an earlier main: its rows are read first (ChainService)
        if (s.hasData && !s.role) { log(`${s.db.provider}: holds unknown data, left alone`); continue; }
        await migrate(s.db, false);
        await withDb(s.db, async (c) => {
          await ensureInternal(c);
          await c.query(`INSERT INTO "_db_role" (id, provider, epoch, role) VALUES (1, $1, $2, 'NEW') ON CONFLICT (id) DO NOTHING`, [s.db.provider, epoch]);
          await makeCopy(c);
          await c.query('UPDATE "_sync_state" SET "mainDownSince" = NULL');
        });
      } catch (e) { log(`${s.db.provider}: not ready (${((e as { stderr?: Buffer }).stderr?.toString() || (e as Error).message).replace(/\s+/g, ' ').slice(0, 200)})`); }
    }
    return { main, epoch };
  }
}

if (require.main === module) {
  prepare(configured()).then(({ main, epoch }) => {
    const u = new URL(main.url);
    if (!u.searchParams.has('connection_limit')) u.searchParams.set('connection_limit', '8');
    writeFileSync(process.env.DB_ENV_FILE!, `export DATABASE_URL='${u.toString().replace(/'/g, '%27')}'\nexport DB_MAIN=${main.provider}\nexport DB_EPOCH=${epoch}\n`, { mode: 0o600 });
    log(`using ${main.provider}`);
    process.exit(0);
  }).catch((e) => { console.error(`[db] not started: ${(e as Error).message.slice(0, 300)}`); process.exit(1); });
}
