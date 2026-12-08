#!/usr/bin/env bash
# Render preview: web (Next.js) and API (NestJS) in ONE free service, so it can stay awake within the
# 750 free hours/month. Render's $PORT goes to Next.js; the API listens on 127.0.0.1:4000 behind the /api proxy.
set -euo pipefail
cd "$(dirname "$0")/../.."
WEB_PORT="${PORT:-3000}"
# NEON_DATABASE_URL set: move to Neon. The first start copies every row from the old database and checks the
# counts; only a complete, verified copy switches DATABASE_URL. Later starts never touch the old database.
if [ -n "${NEON_DATABASE_URL:-}" ]; then
  # Accept the value as pasted from Neon (e.g. wrapped in psql '...' or quotes); keep only the URL itself.
  NEON_URL="$(printf '%s' "$NEON_DATABASE_URL" | grep -oE "postgres(ql)?://[^'\" ]+" | head -n1 || true)"
  NEON_URL="${NEON_URL/-pooler./.}" # migrations need the direct (non-pooled) host
  NEON_URL="$(printf '%s' "$NEON_URL" | sed -E 's/([?&])channel_binding=[^&]*&?/\1/; s/[?&]$//')"
  if [ -z "$NEON_URL" ]; then echo "[db] NEON_DATABASE_URL has no postgresql:// URL in it"
  else case "$NEON_URL" in *\?*) ;; *) NEON_URL="$NEON_URL?sslmode=require" ;; esac; fi
  if DATABASE_URL="$NEON_URL" node node_modules/prisma/build/index.js migrate deploy --schema apps/api/prisma/schema.prisma \
    && OLD_DATABASE_URL="$DATABASE_URL" NEW_DATABASE_URL="$NEON_URL" node apps/api/prisma/copy-db.mjs; then
    export DATABASE_URL="$NEON_URL"
    echo "[db] using Neon"
  else
    echo "[db] Neon copy failed, staying on the old database"
  fi
fi
node node_modules/prisma/build/index.js migrate deploy --schema apps/api/prisma/schema.prisma
node apps/api/prisma/bot-admin.mjs || true # preview automation login (owner, 8 Dec 2026)
# 512 MB instance: cap each Node heap so the two servers fit together.
PORT=4000 node --max-old-space-size=180 apps/api/dist/apps/api/src/main.js &
(cd apps/web && PORT="$WEB_PORT" API_URL=http://127.0.0.1:4000 node --max-old-space-size=200 ../../node_modules/next/dist/bin/next start -p "$WEB_PORT" -H 0.0.0.0) &
# Seeds are idempotent but heavy (tsx); run them only when asked (RUN_SEEDS=1), e.g. on a fresh database.
if [ "${RUN_SEEDS:-0}" = "1" ]; then
  (sleep 30; node --max-old-space-size=120 node_modules/tsx/dist/cli.mjs apps/api/prisma/seed-plans.ts && node --max-old-space-size=120 node_modules/tsx/dist/cli.mjs apps/api/prisma/seed-preview.ts) &
fi
# If either server exits, stop the container so Render restarts it.
wait -n
exit 1
