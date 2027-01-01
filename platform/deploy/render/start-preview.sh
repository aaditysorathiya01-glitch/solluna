#!/usr/bin/env bash
# Render preview: web (Next.js) and API (NestJS) in ONE free service, so it can stay awake within the
# 750 free hours/month. Render's $PORT goes to Next.js; the API listens on 127.0.0.1:4000 behind the /api proxy.
set -euo pipefail
cd "$(dirname "$0")/../.."
WEB_PORT="${PORT:-3000}"
# Database chain (owner, 27 Dec 2026; docs/plans/DATABASE_SAFETY_PLAN.md): NEON_DATABASE_URL first, then
# SUPABASE_DATABASE_URL, then AIVEN_DATABASE_URL. The start step finds the main one (never an empty or outdated one).
if [ -n "${NEON_DATABASE_URL:-}${SUPABASE_DATABASE_URL:-}${AIVEN_DATABASE_URL:-}" ]; then
  # A full backup before this version touches anything (BACKUP_DATABASE_URL + BACKUP_NAME, once per name).
  node --max-old-space-size=200 apps/api/dist/apps/api/src/chain/first-backup.js
  DB_ENV_FILE="$(mktemp)"; export DB_ENV_FILE
  PLATFORM_DIR="$PWD" node --max-old-space-size=200 apps/api/dist/apps/api/src/chain/start.js
  # shellcheck disable=SC1090
  . "$DB_ENV_FILE"; rm -f "$DB_ENV_FILE"
fi
node node_modules/prisma/build/index.js migrate deploy --schema apps/api/prisma/schema.prisma
node apps/api/prisma/bot-admin.mjs || true # preview automation login (owner, 8 Dec 2026)
node apps/api/prisma/close-test-logins.mjs || true # go-live, only with CLOSE_TEST_LOGINS=1
# 512 MB instance: cap each Node heap so the two servers fit together.
# Fewer malloc arenas and small young generations keep the resident memory down (measured 29 Dec 2026).
export MALLOC_ARENA_MAX=2
PORT=4000 node --max-semi-space-size=4 --max-old-space-size=180 apps/api/dist/apps/api/src/main.js &
(cd apps/web && PORT="$WEB_PORT" API_URL=http://127.0.0.1:4000 node --max-semi-space-size=4 --max-old-space-size=160 ../../node_modules/next/dist/bin/next start -p "$WEB_PORT" -H 0.0.0.0) &
# Seeds are idempotent but heavy (tsx); run them only when asked (RUN_SEEDS=1), e.g. on a fresh database.
if [ "${RUN_SEEDS:-0}" = "1" ]; then
  (sleep 30; node --max-old-space-size=120 node_modules/tsx/dist/cli.mjs apps/api/prisma/seed-plans.ts && node --max-old-space-size=120 node_modules/tsx/dist/cli.mjs apps/api/prisma/seed-preview.ts) &
fi
# If either server exits, stop the container so Render restarts it.
wait -n
exit 1
