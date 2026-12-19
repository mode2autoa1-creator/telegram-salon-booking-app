#!/usr/bin/env bash
# Runs a pnpm script against the demo database and demo sheet (.env.demo overrides .env).
# Usage: pnpm demo dev | seed:reset | ledger:resync | migrate
#        pnpm demo reset   full reset: reseed the database, clear the demo sheet rows, push everything again
#        pnpm demo sheet:layout  rebuild the Ukrainian «Дашборд», «Журнал», «Довідник» sheets (formulas and charts)
#        pnpm demo flow    scripted bookings through the running API (needs `pnpm demo dev` and ALLOW_DEV_AUTH=1)
set -euo pipefail
cd "$(dirname "$0")/../../.."
[ -f .env.demo ] || { echo ".env.demo not found" >&2; exit 1; }
set -a; . ./.env.demo; set +a
case "${1:-}" in
  reset)
    pnpm seed:reset
    node --import tsx apps/server/scripts/demo-sheet-clear.ts
    pnpm ledger:resync ;;
  sheet:layout) exec node --import tsx apps/server/scripts/demo-sheet-layout.mjs ;;
  flow) DEMO_API="http://127.0.0.1:${SERVER_PORT:-3001}/api" exec node apps/server/scripts/demo-flow.mjs ;;
  *) exec pnpm "$@" ;;
esac
