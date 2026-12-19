import { runner } from 'node-pg-migrate'
import { resolve } from 'node:path'
import { loadEnvironment, root } from '../src/config'
await runner({
  databaseUrl: loadEnvironment(), dir: resolve(root, 'apps/server/migrations'),
  migrationsTable: 'pgmigrations', singleTransaction: true, direction: 'up'
})
