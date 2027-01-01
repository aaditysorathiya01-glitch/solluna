import { execFileSync } from 'node:child_process';
import { cleanUrl, withDb } from './core';
import { manifest, restore } from './backup';
import { pgStore } from './pg-store';
import { r2FromEnv } from './r2';

/**
 * Brings a backup back into a new, EMPTY database:
 *   RESTORE_DATABASE_URL=... node apps/api/dist/apps/api/src/chain/restore.js 2027-01-05
 * Needs the R2_* values (or BACKUP_DATABASE_URL for the first backup) and DATA_ENCRYPTION_KEY. Run from platform/, with the code of that day or newer.
 */
async function main() {
  const name = process.argv[2];
  const url = cleanUrl(process.env.RESTORE_DATABASE_URL, 'SUPABASE');
  const r2 = process.env.BACKUP_DATABASE_URL ? pgStore(process.env.BACKUP_DATABASE_URL) : r2FromEnv();
  if (!name || !url || !r2) throw new Error('give the backup name, RESTORE_DATABASE_URL and the R2_* values');
  const m = await manifest(r2, name);
  if (!m) throw new Error(`no backup ${name}`);
  execFileSync('npx', ['prisma', 'migrate', 'deploy', '--schema', 'apps/api/prisma/schema.prisma'], { env: { ...process.env, DATABASE_URL: url }, stdio: 'inherit' });
  await withDb({ provider: 'SUPABASE', url }, async (c) => {
    const now = (await c.query('SELECT max(migration_name) AS m FROM "_prisma_migrations"')).rows[0].m;
    if (now !== m.migration) throw new Error(`the tables are at ${now}, the backup at ${m.migration}: check out the code of ${m.at.slice(0, 10)} first`);
    await restore(r2, name, c);
  });
  console.log(`restored ${name}: ${Object.keys(m.tables).length} tables, counts and checksums equal`);
}
main().catch((e) => { console.error((e as Error).message); process.exit(1); });
