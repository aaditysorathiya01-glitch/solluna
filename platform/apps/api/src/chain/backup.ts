import { once } from 'node:events';
import { createGunzip, createGzip } from 'node:zlib';
import { createInterface } from 'node:readline';
import { Readable } from 'node:stream';
import { Client } from 'pg';
import { attachFks, differences, ensureInternal, fingerprint, makeCopy, q, tables, tx } from './core';
import { keyFor, R2, seal, unseal } from './r2';

/**
 * One backup = parts of at most about 8 MB, each compressed and encrypted, plus a manifest written last.
 * A backup without its manifest is unfinished and does not count.
 */
const PART = 8 * 1024 * 1024;
export type Manifest = { at: string; migration: string; tables: Record<string, string>; parts: number; bytes: number };
const partKey = (name: string, i: number) => `backups/${name}/part-${String(i).padStart(5, '0')}`;

export async function backup(c: Client, r2: R2, name: string): Promise<Manifest> {
  const key = keyFor('backup');
  return tx(c, 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY', async () => {
    let parts = 0; let bytes = 0; let chunks: Buffer[] = []; let size = 0;
    let gz = createGzip(); gz.on('data', (d: Buffer) => { chunks.push(d); size += d.length; });
    const flush = async () => {
      gz.end(); await once(gz, 'end');
      const body = seal(Buffer.concat(chunks), key);
      await r2.put(partKey(name, parts++), body);
      bytes += body.length; chunks = []; size = 0;
      gz = createGzip(); gz.on('data', (d: Buffer) => { chunks.push(d); size += d.length; });
    };
    let raw = 0;
    for (const t of await tables(c)) {
      await c.query(`DECLARE bk NO SCROLL CURSOR FOR SELECT x::text AS r FROM ${q(t.name)} x`);
      for (;;) {
        const rows = (await c.query(`FETCH ${t.name === 'FileBlob' ? 1 : t.name === 'PortalRun' ? 2 : 50} FROM bk`)).rows;
        if (!rows.length) break;
        for (const { r } of rows) { const line = `${JSON.stringify([t.name, r])}\n`; raw += line.length; if (!gz.write(line)) await once(gz, 'drain'); }
        if (size > PART || raw > 4 * PART) { await flush(); raw = 0; }
      }
      await c.query('CLOSE bk');
    }
    await flush();
    const m: Manifest = { at: new Date().toISOString(), migration: (await c.query('SELECT max(migration_name) AS m FROM "_prisma_migrations" WHERE finished_at IS NOT NULL')).rows[0].m, tables: await fingerprint(c), parts, bytes };
    await r2.put(`backups/${name}/manifest`, seal(Buffer.from(JSON.stringify(m)), key));
    return m;
  });
}

export async function manifest(r2: R2, name: string): Promise<Manifest | null> {
  const b = await r2.get(`backups/${name}/manifest`);
  return b && JSON.parse(unseal(b, keyFor('backup')).toString()) as Manifest;
}

async function* rowsOf(r2: R2, name: string, m: Manifest): AsyncGenerator<[string, string]> {
  for (let i = 0; i < m.parts; i++) {
    const b = await r2.get(partKey(name, i));
    if (!b) throw new Error(`part ${i} of ${name} is missing`);
    for await (const line of createInterface({ input: Readable.from([unseal(b, keyFor('backup'))]).pipe(createGunzip()), crlfDelay: Infinity })) if (line) yield JSON.parse(line) as [string, string];
  }
}

/** Opens every part and counts the rows: a backup that cannot be read is found the same night. */
export async function checkBackup(r2: R2, name: string) {
  const m = await manifest(r2, name);
  if (!m) throw new Error(`${name} has no manifest`);
  const n: Record<string, number> = {};
  for await (const [t] of rowsOf(r2, name, m)) n[t] = (n[t] ?? 0) + 1;
  for (const [t, f] of Object.entries(m.tables)) if ((n[t] ?? 0) !== Number(f.split(':')[0])) throw new Error(`${name}: ${t} has ${n[t] ?? 0} rows, expected ${f.split(':')[0]}`);
  return m;
}

/** Into an EMPTY database whose tables are at the same migration as the backup. */
export async function restore(r2: R2, name: string, c: Client) {
  const m = await manifest(r2, name);
  if (!m) throw new Error(`${name} has no manifest`);
  if ((await c.query('SELECT 1 FROM "User" LIMIT 1')).rowCount) throw new Error('this database already holds data; restore only into an empty one');
  await ensureInternal(c);
  await makeCopy(c);
  await tx(c, 'BEGIN', async () => {
    const list = await tables(c);
    await c.query(`TRUNCATE ${list.map((t) => q(t.name)).join(', ')}`);
    let t = ''; let rows: string[] = []; let size = 0;
    const put = async () => { if (rows.length) await c.query(`INSERT INTO ${q(t)} SELECT * FROM unnest($1::${q(t)}[])`, [rows]); rows = []; size = 0; };
    for await (const [name2, r] of rowsOf(r2, name, m)) {
      if (name2 !== t || rows.length >= 50 || size > 1e6) { await put(); t = name2; }
      rows.push(r); size += r.length;
    }
    await put();
  });
  // The usage meter does not exist in a backup of a version before 27 Dec 2026.
  const bad = differences(await fingerprint(c), m.tables).filter((t) => t !== '_db_meter' || t in m.tables);
  if (bad.length) throw new Error(`restored, but these tables differ: ${bad.join(', ')}`);
  await attachFks(c);
  return m;
}
