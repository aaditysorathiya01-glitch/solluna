import { Client } from 'pg';
import { withDb } from './core';
import type { R2 } from './r2';

/** Keeps encrypted backup parts in another Postgres while Cloudflare R2 is not connected (1 Jan 2027). Same shape as R2. */
export function pgStore(url: string): R2 {
  const run = <T>(fn: (c: Client) => Promise<T>) => withDb({ provider: 'SUPABASE', url }, async (c) => {
    await c.query('CREATE TABLE IF NOT EXISTS backup_part (key text PRIMARY KEY, body bytea NOT NULL, at timestamptz NOT NULL DEFAULT now())');
    return fn(c);
  });
  return {
    put: (key, body) => run(async (c) => { await c.query('INSERT INTO backup_part (key, body) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET body = excluded.body, at = now()', [key, body]); }),
    get: (key) => run(async (c) => ((await c.query('SELECT body FROM backup_part WHERE key = $1', [key])).rows[0]?.body as Buffer) ?? null),
    del: (key) => run(async (c) => { await c.query('DELETE FROM backup_part WHERE key = $1', [key]); }),
    list: (prefix) => run(async (c) => (await c.query('SELECT key, length(body)::int AS size FROM backup_part WHERE starts_with(key, $1) ORDER BY key', [prefix])).rows),
  };
}
