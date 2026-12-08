// One-time copy of every table from the old database (OLD_DATABASE_URL) into a new one (NEW_DATABASE_URL).
// The new database must already have the schema (prisma migrate deploy). Runs once: a marker table on the
// new database records success, and after that the old database is never contacted again.
// Exit 0 = new database is complete and verified; anything else = keep using the old one.
import prismaPkg from '@prisma/client';

const { PrismaClient } = prismaPkg;
const OLD = process.env.OLD_DATABASE_URL;
const NEW = process.env.NEW_DATABASE_URL;
if (!OLD || !NEW) throw new Error('OLD_DATABASE_URL and NEW_DATABASE_URL are required');

const dst = new PrismaClient({ datasourceUrl: NEW });
const q = (s) => `"${s.replace(/"/g, '""')}"`;

async function main() {
  await dst.$executeRawUnsafe('CREATE TABLE IF NOT EXISTS "_copy_done" (at timestamptz NOT NULL DEFAULT now(), counts jsonb)');
  const done = await dst.$queryRawUnsafe('SELECT at FROM "_copy_done" LIMIT 1');
  if (done.length) {
    console.log(`[copy-db] already copied at ${done[0].at.toISOString()}, nothing to do`);
    return;
  }

  const src = new PrismaClient({ datasourceUrl: OLD });
  try {
    const tables = (
      await dst.$queryRawUnsafe(
        `SELECT table_name AS t FROM information_schema.tables
         WHERE table_schema = 'public' AND table_type = 'BASE TABLE'
           AND table_name NOT IN ('_prisma_migrations', '_copy_done') ORDER BY 1`,
      )
    ).map((r) => r.t);

    // Foreign keys off while copying, so table order does not matter; restored (and so re-checked) after.
    const fks = await dst.$queryRawUnsafe(
      `SELECT conrelid::regclass::text AS tbl, conname AS name, pg_get_constraintdef(oid) AS def
       FROM pg_constraint WHERE contype = 'f' AND connamespace = 'public'::regnamespace`,
    );
    for (const fk of fks) await dst.$executeRawUnsafe(`ALTER TABLE ${fk.tbl} DROP CONSTRAINT ${q(fk.name)}`);
    await dst.$executeRawUnsafe(`TRUNCATE ${tables.map(q).join(', ')}`);

    const counts = {};
    for (const t of tables) {
      const cols = (
        await dst.$queryRawUnsafe(
          `SELECT column_name AS c FROM information_schema.columns
           WHERE table_schema = 'public' AND table_name = $1 ORDER BY ordinal_position`,
          t,
        )
      ).map((r) => q(r.c));
      const list = cols.join(', ');
      const batch = t === 'FileBlob' ? 5 : 200;
      let copied = 0;
      for (;;) {
        const [{ j }] = await src.$queryRawUnsafe(
          `SELECT coalesce(json_agg(x), '[]')::text AS j FROM (SELECT * FROM ${q(t)} ORDER BY ctid LIMIT ${batch} OFFSET ${copied}) x`,
        );
        if (j === '[]') break;
        const n = await dst.$executeRawUnsafe(
          `INSERT INTO ${q(t)} (${list}) SELECT ${list} FROM json_populate_recordset(NULL::${q(t)}, $1::json)`,
          j,
        );
        copied += n;
        if (n < batch) break;
      }
      const [{ n: srcN }] = await src.$queryRawUnsafe(`SELECT count(*)::int AS n FROM ${q(t)}`);
      if (srcN !== copied) throw new Error(`${t}: old has ${srcN} rows, copied ${copied}`);
      counts[t] = copied;
      console.log(`[copy-db] ${t}: ${copied}`);
    }

    for (const fk of fks) await dst.$executeRawUnsafe(`ALTER TABLE ${fk.tbl} ADD CONSTRAINT ${q(fk.name)} ${fk.def}`);

    // Autoincrement columns: move each sequence past the copied rows.
    const serials = await dst.$queryRawUnsafe(
      `SELECT table_name AS t, column_name AS c FROM information_schema.columns
       WHERE table_schema = 'public' AND column_default LIKE 'nextval(%'`,
    );
    for (const s of serials) {
      await dst.$executeRawUnsafe(
        `SELECT setval(pg_get_serial_sequence('${q(s.t)}', '${s.c}'), coalesce((SELECT max(${q(s.c)}) FROM ${q(s.t)}), 0) + 1, false)`,
      );
    }

    await dst.$executeRawUnsafe('INSERT INTO "_copy_done" (counts) VALUES ($1::jsonb)', JSON.stringify(counts));
    const total = Object.values(counts).reduce((a, b) => a + b, 0);
    console.log(`[copy-db] done: ${tables.length} tables, ${total} rows, verified`);
  } finally {
    await src.$disconnect();
  }
}

main()
  .then(() => dst.$disconnect())
  .catch(async (e) => {
    console.error(`[copy-db] FAILED: ${e.message}`);
    await dst.$disconnect().catch(() => {});
    process.exit(1);
  });
