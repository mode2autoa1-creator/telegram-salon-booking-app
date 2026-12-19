import pg from 'pg'
import { loadEnvironment } from '../src/config'
import { populateDemo } from './demo-fixture'

async function seed() {
  const connectionString = loadEnvironment()
  const reset = process.argv[2] === '--reset'
  if (process.env.NODE_ENV !== 'development' || process.env.ALLOW_DEMO_SEED !== '1')
    throw new Error('Demo seed requires NODE_ENV=development and ALLOW_DEMO_SEED=1')
  const url = new URL(connectionString)
  if (!/^\/[a-z0-9_]+_demo$/.test(url.pathname))
    throw new Error('Demo seed requires a dedicated DATABASE_URL database ending in _demo')

  const client = new pg.Client({ connectionString, options: '-c search_path=public' })
  await client.connect()
  try {
    await client.query('BEGIN')
    await client.query('SET LOCAL search_path = public')
    await client.query('SELECT pg_advisory_xact_lock(71800, 2)')
    const tables = `public.ledger_sync_state, public.sheet_rows, public.audit_log, public.sync_outbox,
      public.payment, public.reminder, public.staff_notification, public.staff_digest, public.time_off,
      public.appointment_service, public.appointment, public.client, public.working_hours, public.staff_service,
      public.service, public.staff, public.settings, public.business`
    await client.query('LOCK TABLE ' + tables + ' IN ACCESS EXCLUSIVE MODE')
    const { rows: [target] } = await client.query(
      "SELECT current_database() AS db, to_regclass('public.demo_seed_marker') IS NOT NULL AS marked")
    if (target.db !== url.pathname.slice(1)) throw new Error('Unexpected demo database')
    if (!target.marked) {
      if (reset) throw new Error('Run seed on the empty demo database before resetting')
      const populated = tables.split(',').map(table => `EXISTS (SELECT 1 FROM ${table.trim()})`).join(' OR ')
      const { rows: [state] } = await client.query('SELECT ' + populated + ' AS populated')
      if (state.populated) throw new Error('The demo database must be empty on first seed')
      await client.query('CREATE TABLE public.demo_seed_marker (initialized_at timestamptz NOT NULL DEFAULT now())')
      await client.query('INSERT INTO public.demo_seed_marker DEFAULT VALUES')
    } else if (reset) {
      // Explicit list and no CASCADE: unknown dependencies must make the reset fail.
      await client.query('TRUNCATE ' + tables)
    }
    if (!target.marked || reset) await populateDemo(client, { history: true })
    await client.query('COMMIT')
    console.log(reset ? 'Demo data reset' : target.marked ? 'Demo data already seeded' : 'Demo data seeded')
  } catch (error) {
    await client.query('ROLLBACK')
    throw error
  } finally {
    await client.end()
  }
}

seed().catch(error => {
  const message = error instanceof Error ? error.message : ''
  const safe = ['Demo seed requires', 'The demo database must be empty', 'Run seed on the empty', 'Unexpected demo database']
  console.error(safe.some(prefix => message.startsWith(prefix)) ? message : 'Demo seed failed. Check the local database and migrations.')
  process.exitCode = 1
})
