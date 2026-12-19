import pg from 'pg'
import { loadEnvironment } from '../src/config'
import { database } from '../src/db'
import { createLedgerSink, ledgerConfig } from '../src/ledger-config'
import { LedgerSyncError, safeLedgerError } from '../src/ledger-errors'
import { resyncLedger } from '../src/ledger-resync'

try {
  const connectionString = loadEnvironment()
  const config = ledgerConfig(process.env)
  const sink = await createLedgerSink(config)
  const db = database(new pg.Pool({ connectionString }))
  try {
    const result = await resyncLedger(db, sink, config.maskPhones)
    console.log(`Ledger resync: ${result.queued - result.pending}/${result.queued} jobs synced`)
    if (result.pending) {
      const state = await db.selectFrom('ledger_sync_state').select('last_error')
        .where('destination', '=', config.destination).executeTakeFirst()
      throw new LedgerSyncError('Ledger resync is incomplete. Remaining jobs will retry in the worker.'
        + (state?.last_error ? ' ' + state.last_error : ''))
    }
  } finally { await db.destroy() }
} catch (error) {
  console.error(safeLedgerError(error))
  process.exitCode = 1
}
