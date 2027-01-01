import { backup, checkBackup, manifest } from './backup';
import { configured, withDb } from './core';
import { pgStore } from './pg-store';

/**
 * Before a new version starts (start-preview.sh): one full backup of the main database into BACKUP_DATABASE_URL, a database at
 * another company, encrypted with DATA_ENCRYPTION_KEY. Every part is opened again and counted. Made once per BACKUP_NAME;
 * while it is missing the new version does not start, so Render keeps the earlier one running.
 */
const log = (m: string) => console.log(`[backup] ${m}`);
async function main() {
  const { BACKUP_DATABASE_URL: url, BACKUP_NAME: name } = process.env;
  const main = configured()[0];
  if (!url || !name || !/^[\w-]+$/.test(name) || !main) return;
  const store = pgStore(url);
  const done = await manifest(store, name);
  if (done) return log(`${name} is there (${done.at})`);
  const t = Date.now();
  await withDb(main, async (c) => {
    log(`${name} starts, database ${Math.round(Number((await c.query('SELECT pg_database_size(current_database()) AS n')).rows[0].n) / 1048576)} MB`);
    await backup(c, store, name);
  });
  const m = await checkBackup(store, name);
  const rows = Object.values(m.tables).reduce((n, f) => n + Number(f.split(':')[0]), 0);
  log(`${name} complete: ${Object.keys(m.tables).length} tables, ${rows} rows, ${m.parts} parts, ${(m.bytes / 1048576).toFixed(1)} MB encrypted, opened and counted in ${Math.round((Date.now() - t) / 1000)} s`);
}
main().then(() => process.exit(0)).catch((e) => {
  log(`failed: ${(e as Error).message.slice(0, 200)}`);
  process.exit(process.env.BACKUP_REQUIRED === '1' ? 1 : 0);
});
