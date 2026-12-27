import { Client } from 'pg';

/**
 * The database chain (owner, 27 Dec 2026; docs/plans/DATABASE_SAFETY_PLAN.md): one MAIN database and ready
 * copies on other providers. Every changed row is noted by a trigger on the main database in the same
 * transaction, and carried to the copies. Rows travel as Postgres' own text form, so they arrive exactly.
 *
 * Which database is the main one is decided by a number (epoch) that grows with every shift: the highest
 * number wins, so an old main that comes back never becomes main by itself.
 */
export type Provider = 'NEON' | 'SUPABASE' | 'AIVEN';
export type Db = { provider: Provider; url: string };
/** Order of preference (owner: Neon first, then Supabase). */
export const ORDER: Provider[] = ['NEON', 'SUPABASE', 'AIVEN'];

const INTERNAL = ['_prisma_migrations', '_copy_done', '_db_role', '_sync_log', '_sync_state', '_sync_fks', '_rescued'];
export const q = (s: string) => `"${s.replace(/"/g, '""')}"`;

/** Accepts the value as pasted (psql '...', quotes); Neon needs its direct host. */
export function cleanUrl(raw: string | undefined, provider: Provider): string | null {
  const m = /postgres(?:ql)?:\/\/[^'"\s]+/.exec(raw ?? '');
  if (!m) return null;
  const u = new URL(m[0]);
  if (provider === 'NEON') u.hostname = u.hostname.replace('-pooler.', '.');
  u.searchParams.delete('channel_binding');
  if (!/^(localhost|127\.)/.test(u.hostname) && !u.searchParams.has('sslmode')) u.searchParams.set('sslmode', 'require');
  return u.toString();
}

export function configured(env: NodeJS.ProcessEnv = process.env): Db[] {
  return ORDER.flatMap((provider) => {
    const url = cleanUrl(env[`${provider}_DATABASE_URL`], provider);
    return url ? [{ provider, url }] : [];
  });
}

export async function open(db: Db, timeoutMs = 15_000): Promise<Client> {
  const u = new URL(db.url);
  const ssl = u.searchParams.get('sslmode');
  for (const k of ['sslmode', 'connection_limit', 'pool_timeout', 'schema', 'pgbouncer']) u.searchParams.delete(k);
  const ca = process.env[`${db.provider}_CA_CERT`];
  // Neon has a public certificate and is verified. Supabase and Aiven use their own authority: verified when its
  // certificate is given, otherwise encrypted only (what sslmode=require means in Postgres itself).
  const c = new Client({
    connectionString: u.toString(), connectionTimeoutMillis: timeoutMs, keepAlive: true, application_name: 'solluna-chain',
    ssl: !ssl || ssl === 'disable' ? false : ca ? { ca } : { rejectUnauthorized: db.provider === 'NEON' },
  });
  c.on('error', () => undefined); // a dropped connection is reported by the query that needs it
  await c.connect();
  await c.query(`SET TIME ZONE 'UTC'; SET DateStyle = 'ISO, YMD'; SET IntervalStyle = 'postgres'; SET bytea_output = 'hex'; SET extra_float_digits = 1; SET search_path = public; SET lock_timeout = '60s'`);
  return c;
}

export async function withDb<T>(db: Db, fn: (c: Client) => Promise<T>, timeoutMs?: number): Promise<T> {
  const c = await open(db, timeoutMs);
  try { return await fn(c); } finally { await c.end().catch(() => undefined); }
}

export async function tx<T>(c: Client, begin: string, fn: () => Promise<T>): Promise<T> {
  await c.query(begin);
  try { const r = await fn(); await c.query('COMMIT'); return r; } catch (e) { await c.query('ROLLBACK').catch(() => undefined); throw e; }
}

export async function ensureInternal(c: Client) {
  await c.query(`
    CREATE TABLE IF NOT EXISTS "_db_role" (id int PRIMARY KEY DEFAULT 1 CHECK (id = 1), provider text NOT NULL, epoch int NOT NULL, role text NOT NULL, since timestamptz NOT NULL DEFAULT now(), note text, "lostFrom" text);
    CREATE TABLE IF NOT EXISTS "_sync_log" (seq bigserial PRIMARY KEY, xid xid8 NOT NULL DEFAULT pg_current_xact_id(), tbl text NOT NULL, pk jsonb NOT NULL, at timestamptz NOT NULL DEFAULT now());
    CREATE INDEX IF NOT EXISTS "_sync_log_xid" ON "_sync_log" (xid);
    CREATE TABLE IF NOT EXISTS "_sync_state" (id int PRIMARY KEY DEFAULT 1 CHECK (id = 1), epoch int NOT NULL, main text NOT NULL, cursor text NOT NULL, "syncedAt" timestamptz NOT NULL, "mainDownSince" timestamptz);
    CREATE TABLE IF NOT EXISTS "_sync_fks" (tbl text NOT NULL, name text NOT NULL, def text NOT NULL, PRIMARY KEY (tbl, name));
    CREATE TABLE IF NOT EXISTS "_rescued" (id bigserial PRIMARY KEY, provider text NOT NULL, epoch int NOT NULL, tbl text NOT NULL, pk jsonb NOT NULL, row text, at timestamptz NOT NULL DEFAULT now(), UNIQUE (provider, epoch, tbl, pk));
    CREATE TABLE IF NOT EXISTS "_db_meter" (provider text NOT NULL, month text NOT NULL, "awakeSec" double precision NOT NULL DEFAULT 0, "bytesOut" double precision NOT NULL DEFAULT 0, PRIMARY KEY (provider, month));
  `);
  // Supabase publishes the public schema through its own web API: close it for our tables.
  const web = await c.query(`SELECT rolname FROM pg_roles WHERE rolname IN ('anon', 'authenticated')`);
  for (const { rolname } of web.rows) {
    await c.query(`REVOKE ALL ON ALL TABLES IN SCHEMA public FROM ${q(rolname)}; REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM ${q(rolname)}; REVOKE ALL ON ALL FUNCTIONS IN SCHEMA public FROM ${q(rolname)};
      ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON TABLES FROM ${q(rolname)}; REVOKE USAGE ON SCHEMA public FROM ${q(rolname)}`);
  }
}

export type Table = { name: string; pk: string[] };
export async function markBehind(c: Client, epoch: number) {
  await ensureInternal(c);
  await c.query(`UPDATE "_db_role" SET epoch = $1, role = 'OLD', since = now()`, [epoch]);
}

export async function tables(c: Client): Promise<Table[]> {
  const r = await c.query(
    `SELECT t.table_name AS name, array_agg(a.attname::text ORDER BY k.ord) AS pk
     FROM information_schema.tables t
     JOIN pg_constraint p ON p.conrelid = format('public.%I', t.table_name)::regclass AND p.contype = 'p'
     CROSS JOIN LATERAL unnest(p.conkey) WITH ORDINALITY k(num, ord)
     JOIN pg_attribute a ON a.attrelid = p.conrelid AND a.attnum = k.num
     WHERE t.table_schema = 'public' AND t.table_type = 'BASE TABLE' AND NOT t.table_name = ANY($1::text[])
     GROUP BY 1 ORDER BY 1`, [INTERNAL]);
  const all = await c.query(`SELECT count(*)::int AS n FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE' AND NOT table_name = ANY($1::text[])`, [INTERNAL]);
  if (all.rows[0].n !== r.rows.length) throw new Error('a table has no primary key, it cannot be copied');
  return r.rows;
}

/** On the main database: every insert, update and delete leaves a note, in the same transaction. */
export async function installTriggers(c: Client) {
  await tx(c, 'BEGIN', async () => {
    for (const t of await tables(c)) {
      const fn = q(`_sync_${t.name}`);
      const pk = (v: string) => `jsonb_build_object(${t.pk.map((k) => `'${k.replace(/'/g, "''")}', ${v}.${q(k)}`).join(', ')})`;
      const lit = `'${t.name.replace(/'/g, "''")}'`;
      await c.query(`CREATE OR REPLACE FUNCTION ${fn}() RETURNS trigger LANGUAGE plpgsql AS $f$ BEGIN
        IF TG_OP <> 'INSERT' THEN INSERT INTO "_sync_log" (tbl, pk) VALUES (${lit}, ${pk('OLD')}); END IF;
        IF TG_OP = 'INSERT' OR (TG_OP = 'UPDATE' AND ${pk('OLD')} <> ${pk('NEW')}) THEN INSERT INTO "_sync_log" (tbl, pk) VALUES (${lit}, ${pk('NEW')}); END IF;
        RETURN NULL; END $f$`);
      await c.query(`CREATE OR REPLACE TRIGGER "_sync" AFTER INSERT OR UPDATE OR DELETE ON ${q(t.name)} FOR EACH ROW EXECUTE FUNCTION ${fn}()`);
    }
  });
}
async function dropTriggers(c: Client) {
  const r = await c.query(`SELECT c.relname AS t FROM pg_trigger g JOIN pg_class c ON c.oid = g.tgrelid WHERE g.tgname = '_sync' AND NOT g.tgisinternal`);
  for (const { t } of r.rows) await c.query(`DROP TRIGGER "_sync" ON ${q(t)}`);
}

/** Copies carry no foreign keys while they follow the main one (rows arrive in any order); definitions are kept. */
async function detachFks(c: Client) {
  const r = await c.query(`SELECT conrelid::regclass::text AS tbl, conname AS name, pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE contype = 'f' AND connamespace = 'public'::regnamespace`);
  for (const f of r.rows) {
    await c.query('INSERT INTO "_sync_fks" (tbl, name, def) VALUES ($1, $2, $3) ON CONFLICT (tbl, name) DO UPDATE SET def = excluded.def', [f.tbl, f.name, f.def.replace(/ NOT VALID$/, '')]);
    await c.query(`ALTER TABLE ${f.tbl} DROP CONSTRAINT ${q(f.name)}`);
  }
}
/** Puts the foreign keys back; returns the ones whose old rows do not fit (only possible after a sudden loss). */
export async function attachFks(c: Client): Promise<string[]> {
  const bad: string[] = [];
  for (const f of (await c.query('SELECT tbl, name, def FROM "_sync_fks"')).rows) {
    if (!(await c.query(`SELECT 1 FROM pg_constraint WHERE conname = $1 AND conrelid = $2::regclass`, [f.name, f.tbl])).rowCount) {
      await c.query(`ALTER TABLE ${f.tbl} ADD CONSTRAINT ${q(f.name)} ${f.def} NOT VALID`);
      try { await c.query(`ALTER TABLE ${f.tbl} VALIDATE CONSTRAINT ${q(f.name)}`); } catch { bad.push(`${f.tbl}.${f.name}`); }
    }
    await c.query('DELETE FROM "_sync_fks" WHERE tbl = $1 AND name = $2', [f.tbl, f.name]);
  }
  return bad;
}

export async function makeCopy(c: Client) { await dropTriggers(c); await tx(c, 'BEGIN', () => detachFks(c)); }

async function fixSequences(c: Client) {
  const r = await c.query(`SELECT table_name AS t, column_name AS c FROM information_schema.columns WHERE table_schema = 'public' AND column_default LIKE 'nextval(%' AND NOT table_name = ANY($1::text[])`, [INTERNAL]);
  // After a sudden loss the newest numbers may be missing here: leave a gap instead of using one twice.
  for (const s of r.rows) await c.query(`SELECT setval(pg_get_serial_sequence($1, $2), coalesce((SELECT max(${q(s.c)}) FROM ${q(s.t)}), 0) + $3, false)`, [q(s.t), s.c, 1]);
}

/** Rows per trip: files and bot runs (screenshots) are large, and the server has little memory. */
const batchOf = (t: string) => (t === 'FileBlob' ? 1 : t === 'PortalRun' ? 2 : 50);
const insertSql = (t: string) => `INSERT INTO ${q(t)} SELECT * FROM unnest($1::${q(t)}[])`;
const keys = (t: Table) => t.pk.map((k) => `x.${q(k)} = k.${q(k)}`).join(' AND ');

/** Full copy, from one moment of the main database. */
export async function seed(main: Client, copy: Client, epoch: number, provider: Provider, onBytes: (n: number) => void = () => undefined) {
  await makeCopy(copy);
  const list = await tables(main);
  const theirs = (await tables(copy)).map((t) => t.name).join();
  if (theirs !== list.map((t) => t.name).join()) throw new Error('the copy does not have the same tables');
  return tx(main, 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY', async () => {
    const cursor = (await main.query(`SELECT pg_snapshot_xmin(pg_current_snapshot())::text AS x`)).rows[0].x as string;
    let rows = 0;
    await tx(copy, 'BEGIN', async () => {
      await copy.query(`TRUNCATE ${list.map((t) => q(t.name)).join(', ')}, "_sync_log"`);
      for (const t of list) {
        await main.query(`DECLARE cur NO SCROLL CURSOR FOR SELECT x::text AS r FROM ${q(t.name)} x`);
        for (;;) {
          const part = (await main.query(`FETCH ${batchOf(t.name)} FROM cur`)).rows.map((r) => r.r as string);
          if (!part.length) break;
          onBytes(part.reduce((n, r) => n + r.length, 0));
          await copy.query(insertSql(t.name), [part]);
          rows += part.length;
        }
        await main.query('CLOSE cur');
      }
      await saveState(copy, epoch, provider, cursor);
      await setRole(copy, epoch, 'COPY');
    });
    return rows;
  });
}

async function saveState(c: Client, epoch: number, main: Provider, cursor: string) {
  await c.query(`INSERT INTO "_sync_state" (id, epoch, main, cursor, "syncedAt") VALUES (1, $1, $2, $3, now())
    ON CONFLICT (id) DO UPDATE SET epoch = $1, main = $2, cursor = $3, "syncedAt" = now(), "mainDownSince" = NULL`, [epoch, main, cursor]);
}
async function setRole(c: Client, epoch: number, role: 'MAIN' | 'COPY' | 'OLD', note: string | null = null, lostFrom: string | null = null) {
  await c.query(`UPDATE "_db_role" SET epoch = $1, role = $2, since = now(), note = $3, "lostFrom" = $4`, [epoch, role, note, lostFrom]);
}

/** Carries the changes since the last time. Returns the number of rows, or 'SEED' when a full copy is needed. */
export async function follow(main: Client, copy: Client, epoch: number, onBytes: (n: number) => void = () => undefined): Promise<number | 'SEED'> {
  const st = (await copy.query('SELECT epoch, cursor FROM "_sync_state"')).rows[0];
  if (!st || st.epoch !== epoch) return 'SEED';
  // Notes are cleaned after 45 days: a copy that slept longer starts again from a full copy.
  const kept = (await main.query(`SELECT note FROM "_db_role"`)).rows[0]?.note as string | null;
  const cleaned = /^cleaned:(\d+)$/.exec(kept ?? '')?.[1];
  if (cleaned && BigInt(st.cursor) < BigInt(cleaned)) return 'SEED';
  const meta = new Map((await tables(main)).map((t) => [t.name, t]));
  let total = 0;
  for (let round = 0; round < 500; round++) {
    const from = (await copy.query('SELECT cursor FROM "_sync_state"')).rows[0].cursor as string;
    const step = await tx(main, 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY', async () => {
      // Only finished transactions: everything below xmin is committed or gone.
      const xmin = (await main.query(`SELECT pg_snapshot_xmin(pg_current_snapshot())::text AS x`)).rows[0].x as string;
      const cut = (await main.query(`SELECT xid::text AS x FROM "_sync_log" WHERE xid >= $1::xid8 AND xid < $2::xid8 ORDER BY xid OFFSET 300 LIMIT 1`, [from, xmin])).rows[0]?.x as string | undefined;
      const to = cut ? (BigInt(cut) + 1n).toString() : xmin;
      const notes = (await main.query(`SELECT DISTINCT tbl, pk::text AS pk FROM "_sync_log" WHERE xid >= $1::xid8 AND xid < $2::xid8`, [from, to])).rows as { tbl: string; pk: string }[];
      const by = new Map<string, string[]>();
      for (const n of notes) if (meta.has(n.tbl)) by.set(n.tbl, [...(by.get(n.tbl) ?? []), n.pk]);
      await tx(copy, 'BEGIN', async () => {
        // First every touched row goes, then the current ones come: no clash on unique values.
        for (const [t, pks] of by) await copy.query(`DELETE FROM ${q(t)} x USING jsonb_populate_recordset(NULL::${q(t)}, $1::jsonb) k WHERE ${keys(meta.get(t)!)}`, [`[${pks.join(',')}]`]);
        for (const [t, pks] of by) for (let i = 0; i < pks.length; i += batchOf(t)) {
          const part = (await main.query(`SELECT x::text AS r FROM ${q(t)} x JOIN jsonb_populate_recordset(NULL::${q(t)}, $1::jsonb) k ON ${keys(meta.get(t)!)}`, [`[${pks.slice(i, i + batchOf(t)).join(',')}]`])).rows.map((r) => r.r as string);
          if (!part.length) continue;
          onBytes(part.reduce((n, r) => n + r.length, 0));
          await copy.query(insertSql(t), [part]);
        }
        await copy.query(`UPDATE "_sync_state" SET cursor = $1, "syncedAt" = now(), "mainDownSince" = NULL`, [to]);
      });
      return { rows: notes.length, more: !!cut };
    });
    total += step.rows;
    if (!step.more) return total;
  }
  return total;
}

/** Notes every copy already has are not needed any more; after 45 days they go in any case. */
export async function trimLog(main: Client, cursors: string[]) {
  if (cursors.length) await main.query(`DELETE FROM "_sync_log" WHERE xid < $1::xid8`, [cursors.reduce((a, b) => (BigInt(a) < BigInt(b) ? a : b))]);
  const r = await main.query(`DELETE FROM "_sync_log" WHERE at < now() - interval '45 days' RETURNING xid::text AS x`);
  if (r.rowCount) await main.query(`UPDATE "_db_role" SET note = $1`, [`cleaned:${r.rows.reduce((m, x) => (BigInt(x.x) > m ? BigInt(x.x) : m), 0n) + 1n}`]);
}

/** Row count and checksum of every table: equal on both sides or the shift does not happen. */
export async function fingerprint(c: Client): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const t of await tables(c)) {
    const r = (await c.query(`SELECT count(*)::text || ':' || coalesce(sum(('x' || substr(md5(x::text), 1, 15))::bit(60)::bigint), 0)::text AS f FROM ${q(t.name)} x`)).rows[0];
    out[t.name] = r.f;
  }
  return out;
}
export const differences = (a: Record<string, string>, b: Record<string, string>) => [...new Set([...Object.keys(a), ...Object.keys(b)])].filter((k) => a[k] !== b[k]);

/** The copy becomes the main database. `others` are copies that hold exactly the same data (planned shift only). */
export async function promote(target: Client, provider: Provider, epoch: number, opts: { emergency: boolean; others?: Client[]; note?: string }) {
  const st = (await target.query('SELECT epoch, cursor FROM "_sync_state"')).rows[0];
  if (!st || st.epoch !== epoch) throw new Error(`${provider} does not follow the current main database`);
  const bad = await attachFks(target);
  await fixSequences(target);
  if (opts.emergency) await holdBotWork(target);
  await target.query('TRUNCATE "_sync_log"');
  await installTriggers(target);
  const cursor = (await target.query(`SELECT pg_snapshot_xmin(pg_current_snapshot())::text AS x`)).rows[0].x as string;
  // From this line on the target is the main database.
  await tx(target, 'BEGIN', async () => {
    await setRole(target, epoch + 1, 'MAIN', opts.note ?? null, opts.emergency ? st.cursor : null);
    await target.query('DELETE FROM "_sync_state"');
  });
  for (const o of opts.others ?? []) await asCopy(o, epoch + 1, provider, cursor);
  return { epoch: epoch + 1, bad, cursor };
}
/** A database with exactly the data of the new main one (just compared) follows it from here. */
export async function asCopy(c: Client, epoch: number, main: Provider, cursor: string) {
  await makeCopy(c);
  await tx(c, 'BEGIN', async () => { await c.query('TRUNCATE "_sync_log"'); await saveState(c, epoch, main, cursor); await setRole(c, epoch, 'COPY'); });
}

/**
 * After a sudden loss the last minute may be missing here, so a job that looks unfinished may be done already.
 * It is not repeated by itself: it waits for a person or for the bot's own check on the marketplace.
 */
export async function holdBotWork(c: Client) {
  const note = 'Stopped: the database moved while this was running. Check on the marketplace before starting it again.';
  await c.query(`UPDATE "PortalRun" SET status = 'FAILED', error = $1, "updatedAt" = now() WHERE status = 'RUNNING'`, [note]);
  await c.query(`UPDATE "LabelAutoRun" SET status = 'FAILED', error = $1, "updatedAt" = now() WHERE status IN ('RUNNING', 'WAITING')`, [note]);
  await c.query(`UPDATE "SpfClaim" SET status = 'CONFIRMING', "submittedAt" = coalesce("submittedAt", now()), "updatedAt" = now() WHERE status IN ('RUNNING', 'QUEUED')`);
  await c.query(`UPDATE "AgentRun" SET status = 'FAILED', note = 'database moved', "finishedAt" = now() WHERE status = 'RUNNING'`);
}

/** The old main database is back after a sudden loss: rows that never reached the copy are kept on the new main one. */
export async function rescue(old: Client, oldProvider: Provider, main: Client): Promise<number> {
  const role = (await main.query('SELECT epoch, "lostFrom" FROM "_db_role"')).rows[0];
  if (!role?.lostFrom) return 0;
  const meta = new Map((await tables(old)).map((t) => [t.name, t]));
  const notes = (await old.query(`SELECT DISTINCT tbl, pk::text AS pk FROM "_sync_log" WHERE xid >= $1::xid8`, [role.lostFrom])).rows as { tbl: string; pk: string }[];
  let n = 0;
  for (const { tbl, pk } of notes) {
    if (!meta.has(tbl) || tbl.startsWith('_')) continue;
    const row = (await old.query(`SELECT x::text AS r FROM ${q(tbl)} x JOIN jsonb_populate_record(NULL::${q(tbl)}, $1::jsonb) k ON ${keys(meta.get(tbl)!)}`, [pk])).rows[0]?.r ?? null;
    n += (await main.query(`INSERT INTO "_rescued" (provider, epoch, tbl, pk, row) VALUES ($1, $2, $3, $4::jsonb, $5) ON CONFLICT DO NOTHING`, [oldProvider, role.epoch, tbl, pk, row])).rowCount ?? 0;
  }
  return n;
}

export type Seen = { db: Db; up: boolean; error?: string; role?: { epoch: number; role: string; provider: Provider }; state?: { epoch: number; main: Provider; syncedAt: Date; mainDownSince: Date | null }; hasData?: boolean };
export async function look(db: Db, timeoutMs = 15_000): Promise<Seen> {
  try {
    return await withDb(db, async (c) => {
      const has = async (t: string) => (await c.query(`SELECT to_regclass($1) IS NOT NULL AS ok`, [`public.${q(t)}`])).rows[0].ok as boolean;
      const role = (await has('_db_role')) ? (await c.query('SELECT epoch, role, provider FROM "_db_role"')).rows[0] : undefined;
      const state = (await has('_sync_state')) ? (await c.query('SELECT epoch, main, "syncedAt", "mainDownSince" FROM "_sync_state"')).rows[0] : undefined;
      const hasData = (await has('User')) && ((await c.query('SELECT 1 FROM "User" LIMIT 1')).rowCount ?? 0) > 0;
      return { db, up: true, role, state, hasData };
    }, timeoutMs);
  } catch (e) { return { db, up: false, error: (e as Error).message.slice(0, 160) }; }
}

export type Choice = { use: Db; epoch: number } | { promote: Db; epoch: number } | { wait: string; downMain?: Provider; epoch?: number };
export const DOWN_MS = 5 * 60_000;
/** Which database to start with. Never an empty one while the real one cannot be reached. */
export function choose(seen: Seen[], now = Date.now()): Choice {
  const epoch = Math.max(0, ...seen.map((s) => s.role?.epoch ?? 0), ...seen.map((s) => s.state?.epoch ?? 0));
  if (!epoch) {
    const first = seen.find((s) => s.hasData);
    const down = seen.filter((s) => !s.up);
    if (down.length) return { wait: `${down.map((s) => `${s.db.provider} (${s.error})`).join(', ')} cannot be reached and it is not known yet which database holds the data` };
    return first ? { use: first.db, epoch: 1 } : { wait: 'no database holds SOLLUNA data' };
  }
  const main = seen.find((s) => s.role?.role === 'MAIN' && s.role.epoch === epoch);
  if (main) return { use: main.db, epoch };
  const ready = seen.filter((s) => s.up && s.state?.epoch === epoch).sort((a, b) => b.state!.syncedAt.getTime() - a.state!.syncedAt.getTime());
  const name = ready[0]?.state?.main;
  const since = Math.min(...ready.map((s) => s.state!.mainDownSince?.getTime() ?? Infinity));
  if (ready.length && now - since >= Number(process.env.DB_DOWN_MS ?? DOWN_MS)) return { promote: ready[0].db, epoch };
  return { wait: `${name ?? 'the main database'} cannot be reached`, downMain: name, epoch };
}
