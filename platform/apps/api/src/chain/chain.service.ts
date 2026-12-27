import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { Client } from 'pg';
import { pace } from '../common/pace';
import { PrismaService } from '../common/prisma.service';
import { asCopy, configured, Db, differences, DOWN_MS, fingerprint, follow, look, open, ORDER, promote, Provider, q, rescue, seed, tables, trimLog, withDb } from './core';
import { backup, checkBackup, manifest } from './backup';
import { keyFor, R2, r2FromEnv, seal, unseal } from './r2';

const GB = 1024 ** 3;
const istHour = (now = Date.now()) => new Date(now + 330 * 60_000).getUTCHours();
const istDay = (now = Date.now()) => new Date(now + 330 * 60_000).toISOString().slice(0, 10);
const num = (k: string, d: number) => (process.env[k] === undefined ? d : Number(process.env[k]));

/** Free plan limits (27 Dec 2026). 0 = no limit, e.g. NEON_LIMIT_HOURS=0 on a paid plan. */
export function limits(p: Provider) {
  const base = { NEON: { hours: 100 / num('NEON_CU', 0.25), transfer: 5 * GB, size: 1 * GB }, SUPABASE: { hours: 0, transfer: 5 * GB, size: 0.5 * GB }, AIVEN: { hours: 0, transfer: 0, size: 1 * GB } }[p];
  return { hours: num(`${p}_LIMIT_HOURS`, base.hours), transfer: num(`${p}_LIMIT_TRANSFER_GB`, base.transfer / GB) * GB, size: num(`${p}_LIMIT_SIZE_GB`, base.size / GB) * GB };
}
export type Usage = { hours: number; transfer: number; size: number };
export function shares(p: Provider, u: Usage) {
  const l = limits(p);
  const part = (a: number, b: number) => (b ? a / b : 0);
  const monthly = Math.max(part(u.hours, l.hours), part(u.transfer, l.transfer));
  return { monthly, size: part(u.size, l.size), top: Math.max(monthly, part(u.size, l.size)) };
}
export const SHIFT_AT = 0.85;
/** Where to go, or null. Over 85%: the next database with room. A new month: back to the first choice (Neon). */
export function target(main: Provider, usage: Partial<Record<Provider, Usage>>, ready: Provider[]): Provider | null {
  const share = (p: Provider) => shares(p, usage[p] ?? { hours: 0, transfer: 0, size: usage[main]?.size ?? 0 });
  const room = ORDER.filter((p) => p !== main && ready.includes(p) && share(p).top < 0.7);
  if (share(main).top >= SHIFT_AT) return room[0] ?? null;
  return room.find((p) => ORDER.indexOf(p) < ORDER.indexOf(main) && share(p).monthly < 0.2) ?? null;
}

type CopyState = { provider: Provider; ok: boolean; syncedAt: string | null; error: string | null; retryAt: number };

@Injectable()
export class ChainService implements OnModuleInit {
  private readonly log = new Logger('Database');
  private readonly main = process.env.DB_MAIN as Provider | undefined;
  private readonly epoch = Number(process.env.DB_EPOCH ?? 0);
  private readonly dbs = configured();
  private readonly r2: R2 | null = r2FromEnv();
  private readonly state = new Map<Provider, CopyState>();
  private busy = false;
  private syncedWrites = -1;
  /** A copy that failed is tried again later, not every minute: each try wakes the main database. */
  private retrySync = 0;
  private awakeSec = 0;
  private bytes = 0;
  private lastCopyOfNeon = '';
  private downSince = 0;
  private usage: Partial<Record<Provider, Usage>> = {};
  private lastBackup: { name: string; at: string; bytes: number } | null = null;
  private backupError: string | null = null;
  private backupRetryAt = 0;
  private lastTry: { at: string; to: Provider; result: string } | null = null;

  constructor(private readonly db: PrismaService) {}

  get on() { return !!this.main && this.dbs.some((d) => d.provider === this.main); }
  private one(p: Provider) { return this.dbs.find((d) => d.provider === p)!; }
  private get copies() { return this.dbs.filter((d) => d.provider !== this.main); }
  private get month() { return new Date().toISOString().slice(0, 7); }

  onModuleInit() {
    if (!this.on) return;
    for (const c of this.copies) this.state.set(c.provider, { provider: c.provider, ok: false, syncedAt: null, error: 'not copied yet', retryAt: 0 });
    // A plain timer: it only looks at numbers in memory and goes to the database when something changed.
    setInterval(() => { void this.tick().catch((e) => this.log.warn((e as Error).message)); }, num('DB_SYNC_MS', 60_000)).unref();
  }

  async tick() {
    if (this.busy || pace.frozen) return;
    this.busy = true;
    const step = num('DB_SYNC_MS', 60_000) / 1000;
    try {
      // The database sleeps 5 minutes after its last question.
      if (Date.now() - this.db.lastQueryAt < (300 + step) * 1000) this.awakeSec += step;
      if (await this.checkMain()) return;
      if (this.syncedWrites !== this.db.writes || (this.retrySync && Date.now() >= this.retrySync)) await this.sync();
      await this.nightly();
      await this.maybeShift();
    } finally { this.busy = false; }
  }

  /** Main database unreachable for 5 minutes: restart; the start step moves to the newest copy. */
  private async checkMain(): Promise<boolean> {
    if (this.db.failingSince === 0) { this.downSince = 0; return false; }
    const seen = await look(this.one(this.main!), 10_000);
    if (seen.up) {
      if (this.downSince) for (const c of this.copies) await withDb(c, (x) => x.query('UPDATE "_sync_state" SET "mainDownSince" = NULL'), 8_000).catch(() => undefined);
      this.db.failingSince = 0; this.downSince = 0;
      return false;
    }
    this.downSince ||= this.db.failingSince;
    this.log.warn(`${this.main} cannot be reached (${seen.error})`);
    for (const c of this.copies) await withDb(c, (x) => x.query(`UPDATE "_sync_state" SET "mainDownSince" = coalesce("mainDownSince", $1) WHERE epoch = $2`, [new Date(this.downSince), this.epoch]), 8_000).catch(() => undefined);
    if (Date.now() - this.downSince >= num('DB_DOWN_MS', DOWN_MS) && [...this.state.values()].some((s) => s.syncedAt)) this.stop('moving to the copy');
    return true;
  }

  private stop(why: string) {
    pace.frozen = true;
    this.log.warn(`restarting: ${why}`);
    setTimeout(() => process.exit(0), 300);
  }

  /** Carries new changes to the copies: Supabase and Aiven every minute, Neon (when it is a copy) once a night. */
  async sync() {
    // A write of the last seconds may still be inside an open transaction: then one more round follows.
    const mark = Date.now() - this.db.lastWriteAt > 10_000 ? this.db.writes : -1;
    const main = await open(this.one(this.main!));
    let all = true;
    try {
      const cursors: string[] = [];
      for (const c of this.copies) {
        const s = this.state.get(c.provider)!;
        if (Date.now() < s.retryAt) { all = false; continue; }
        if (c.provider === 'NEON' && s.ok && (this.lastCopyOfNeon === istDay() || istHour() !== 2)) continue;
        try {
          const cur = await this.syncOne(main, c);
          cursors.push(cur);
          Object.assign(s, { ok: true, syncedAt: new Date().toISOString(), error: null, retryAt: 0 });
          if (c.provider === 'NEON') this.lastCopyOfNeon = istDay();
        } catch (e) {
          all = false;
          Object.assign(s, { ok: false, error: (e as Error).message.slice(0, 200), retryAt: Date.now() + 10 * 60_000 });
          this.log.warn(`copy ${c.provider}: ${s.error}`);
        }
      }
      await this.meter(main);
      if (cursors.length === this.copies.length) await trimLog(main, cursors); else await trimLog(main, []);
    } finally { await main.end().catch(() => undefined); }
    this.syncedWrites = mark;
    this.retrySync = all ? 0 : Date.now() + 30 * 60_000;
    this.db.lastQueryAt = Date.now();
  }

  private async syncOne(main: Client, c: Db): Promise<string> {
    return withDb(c, async (copy) => {
      const role = (await copy.query('SELECT role, epoch FROM "_db_role"')).rows[0];
      if (!role) throw new Error('waits for the next start');
      const add = (n: number) => { this.bytes += n; };
      let n = await follow(main, copy, this.epoch, add);
      if (n === 'SEED') {
        if (role.role === 'OLD') await this.keepOld(main, copy, c.provider);
        this.log.log(`${c.provider}: full copy starts`);
        n = await seed(main, copy, this.epoch, this.main!, add);
        this.log.log(`${c.provider}: full copy done, ${n} rows`);
      }
      return (await copy.query('SELECT cursor FROM "_sync_state"')).rows[0].cursor as string;
    });
  }

  /** An earlier main database is back: save what never reached the copy, and a full backup of it, before it is reused. */
  private async keepOld(main: Client, old: Client, p: Provider) {
    const n = await rescue(old, p, main);
    const own = (await old.query('SELECT 1 FROM "_sync_log" LIMIT 1')).rowCount;
    if (!n && !own) return;
    if (!this.r2) throw new Error('an earlier main database is kept as it is: file storage is needed to back it up first');
    const name = `old-${p.toLowerCase()}-${this.epoch}`;
    if (!(await manifest(this.r2, name))) await backup(old, this.r2, name);
    await checkBackup(this.r2, name);
    this.log.warn(`${p}: ${n} rows had not reached the copy; they are kept in _rescued and in backup ${name}`);
  }

  private async meter(main: Client) {
    const aw = this.awakeSec; const by = this.bytes + this.db.takeBytes();
    this.awakeSec = 0; this.bytes = 0;
    await main.query(`INSERT INTO "_db_meter" (provider, month, "awakeSec", "bytesOut") VALUES ($1, $2, $3, $4)
      ON CONFLICT (provider, month) DO UPDATE SET "awakeSec" = "_db_meter"."awakeSec" + $3, "bytesOut" = "_db_meter"."bytesOut" + $4`, [this.main, this.month, aw, by]);
    const rows = (await main.query('SELECT provider, "awakeSec", "bytesOut" FROM "_db_meter" WHERE month = $1', [this.month])).rows;
    const size = Number((await main.query('SELECT pg_database_size(current_database())::text AS n')).rows[0].n);
    for (const p of ORDER) {
      const r = rows.find((x) => x.provider === p);
      this.usage[p] = { hours: (r?.awakeSec ?? 0) / 3600, transfer: r?.bytesOut ?? 0, size };
    }
  }

  /** 3 AM IST: an encrypted backup (from a copy, so the main database can sleep), opened again to check it. Then old files move out if space runs low. */
  private async nightly() {
    if (!this.r2 || istHour() < 3 || istHour() > 6 || Date.now() < this.backupRetryAt || pace.bots) return;
    const name = istDay();
    if (this.lastBackup?.name === name) return;
    try {
      let m = await manifest(this.r2, name);
      if (!m) {
        const from = (['AIVEN', 'SUPABASE'] as Provider[]).find((p) => this.state.get(p)?.ok) ?? this.main!;
        await withDb(this.one(from), (c) => backup(c, this.r2!, name));
        m = await checkBackup(this.r2, name);
        this.log.log(`backup ${name} from ${from}: ${m.parts} parts, ${m.bytes} bytes, checked`);
      }
      this.lastBackup = { name, at: m.at, bytes: m.bytes };
      this.backupError = null;
      await this.oldBackups();
      await this.moveFiles();
    } catch (e) { this.backupError = (e as Error).message.slice(0, 200); this.backupRetryAt = Date.now() + 30 * 60_000; this.log.warn(`backup: ${this.backupError}`); }
  }

  /** 14 daily and 8 weekly (Sunday) backups stay. Backups of an earlier main database ("old-") are never removed here. */
  private async oldBackups() {
    const all = (await this.r2!.list('backups/')).map((x) => x.key);
    const days = [...new Set(all.map((k) => k.split('/')[1]))].filter((n) => /^\d{4}-\d\d-\d\d$/.test(n)).sort().reverse();
    for (const n of days.filter((d) => !keepBackup(d, days))) for (const k of all.filter((x) => x.startsWith(`backups/${n}/`))) await this.r2!.del(k);
  }

  /** Above half of the smallest database limit: files older than a week move to file storage, one by one, each read back first. */
  private async moveFiles() {
    const size = this.usage[this.main!]?.size ?? 0;
    const smallest = Math.min(...this.dbs.map((d) => limits(d.provider).size).filter(Boolean));
    if (!Number.isFinite(smallest) || size < smallest / 2) return;
    const rows = await this.db.$queryRaw<{ id: string }[]>`SELECT id FROM "FileBlob" WHERE length(data) > 0 AND "createdAt" < now() - interval '7 days' ORDER BY "createdAt" LIMIT 500`;
    const key = keyFor('files');
    for (const { id } of rows) {
      const blob = await this.db.fileBlob.findUnique({ where: { id } });
      if (!blob?.data.length) continue;
      const data = Buffer.from(blob.data);
      await this.r2!.put(`files/${id}`, seal(data, key));
      const back = await this.r2!.get(`files/${id}`);
      if (!back || !unseal(back, key).equals(data)) throw new Error(`file ${id} did not arrive`);
      await this.db.fileBlob.update({ where: { id }, data: { data: Buffer.alloc(0) } });
    }
    if (rows.length) this.log.log(`${rows.length} files moved to file storage`);
  }

  private async maybeShift() {
    const ready = [...this.state.values()].filter((s) => s.ok).map((s) => s.provider);
    const to = target(this.main!, this.usage, ready);
    if (!to) return;
    const h = istHour();
    const quiet = pace.idleMs > num('DB_QUIET_MS', 10 * 60_000) && !pace.working && !pace.bots;
    const urgent = shares(this.main!, this.usage[this.main!]!).top >= 0.95;
    if (!quiet || !(urgent || (h >= 2 && h < 4) || process.env.DB_SHIFT_ANY_HOUR === 'on')) return;
    if (this.lastTry && Date.now() - Date.parse(this.lastTry.at) < 60 * 60_000) return;
    await this.shift(to);
  }

  /** Planned move: stop writing, last changes, compare every table, then move. Any difference = nothing moves. */
  async shift(to: Provider): Promise<string> {
    const done = (result: string) => { this.lastTry = { at: new Date().toISOString(), to, result }; this.log.warn(`shift to ${to}: ${result}`); return result; };
    pace.frozen = true;
    const conns: Client[] = [];
    let moved = false;
    try {
      for (let i = 0; i < 60 && pace.running; i++) await new Promise((r) => setTimeout(r, 1000));
      if (pace.running || pace.bots) return done('put off: a job is still running');
      const lock = await open(this.one(this.main!)); conns.push(lock);
      const main = await open(this.one(this.main!)); conns.push(main);
      const tgt = await open(this.one(to)); conns.push(tgt);
      await lock.query(`BEGIN; SET LOCAL lock_timeout = '20s'; LOCK TABLE ${(await tables(main)).map((t) => q(t.name)).join(', ')} IN EXCLUSIVE MODE`);
      if ((await follow(main, tgt, this.epoch)) === 'SEED') return done('put off: the copy is not complete');
      const print = await fingerprint(main);
      const diff = differences(print, await fingerprint(tgt));
      if (diff.length) {
        await tgt.query('UPDATE "_sync_state" SET epoch = 0'); // a fresh full copy is made before the next try
        this.syncedWrites = -1;
        return done(`stopped: ${diff.join(', ')} differ, the main database stays`);
      }
      const same: Client[] = [];
      for (const c of this.copies.filter((x) => x.provider !== to && x.provider !== 'NEON')) {
        const o = await open(c).catch(() => null);
        if (!o) continue;
        conns.push(o);
        try { if ((await follow(main, o, this.epoch)) !== 'SEED' && !differences(print, await fingerprint(o)).length) same.push(o); } catch { /* gets a full copy later */ }
      }
      const { cursor } = await promote(tgt, to, this.epoch, { emergency: false, others: same, note: `planned move from ${this.main}` });
      moved = true;
      await lock.query('COMMIT');
      // The earlier main database stays complete and becomes a copy.
      await asCopy(main, this.epoch + 1, to, cursor).catch((e) => this.log.warn(`old main: ${(e as Error).message}`));
      return done('done');
    } catch (e) { return done(`stopped: ${(e as Error).message.slice(0, 200)}`); } finally {
      for (const c of conns) await c.end().catch(() => undefined);
      if (moved) this.stop(`${to} is the main database`); else pace.frozen = false;
    }
  }

  async status() {
    if (!this.on) return { on: false as const };
    const pct = (p: Provider) => { const s = shares(p, this.usage[p] ?? { hours: 0, transfer: 0, size: 0 }); return { percent: Math.round(s.top * 100), usage: this.usage[p] ?? null, limits: limits(p) }; };
    const rescued = await this.db.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM "_rescued"`;
    return {
      on: true as const, main: this.main!, shiftAt: SHIFT_AT * 100, ...pct(this.main!),
      copies: [...this.state.values()].map(({ provider, ok, syncedAt, error }) => ({ provider, ok, syncedAt, error })),
      missing: ORDER.filter((p) => !this.dbs.some((d) => d.provider === p)),
      backups: { on: !!this.r2, last: this.lastBackup, error: this.backupError }, rescued: rescued[0].n, lastTry: this.lastTry,
    };
  }
}

export function keepBackup(day: string, days: string[]) {
  const sorted = [...days].sort().reverse();
  const sundays = sorted.filter((d) => new Date(`${d}T00:00:00Z`).getUTCDay() === 0);
  return sorted.slice(0, 14).includes(day) || sundays.slice(0, 8).includes(day);
}
