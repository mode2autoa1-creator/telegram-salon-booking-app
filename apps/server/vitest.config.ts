import { defineConfig } from 'vitest/config'
// Postgres test files each migrate their own schema; node-pg-migrate takes a global advisory lock, so run files one by one.
export default defineConfig({ envDir: false, test: { fileParallelism: false, include: ['packages/shared/test/**/*.test.ts', 'apps/*/test/**/*.test.ts'] } })
