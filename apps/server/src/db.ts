import pg from 'pg'
import { Kysely, PostgresDialect } from 'kysely'
import type { DB } from './database'
export type Database = Kysely<DB>
export function database(pool: pg.Pool) {
  return new Kysely<DB>({ dialect: new PostgresDialect({ pool }) })
}
