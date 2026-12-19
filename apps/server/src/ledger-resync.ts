import { randomUUID } from 'node:crypto'
import { sql } from 'kysely'
import type { Database } from './db'
import { drainLedgerBatch, type LedgerSink } from './ledger'

export async function resyncLedger(db: Database, sink: LedgerSink, mask = false) {
  const run = randomUUID()
  // Snapshot the IDs in a single statement. The normal worker reads current values when it writes.
  const result = await sql`
    INSERT INTO sync_outbox (entity, entity_id, op, resync_id)
    SELECT 'appointment', id, 'resync', ${run}::uuid FROM appointment
    UNION ALL
    SELECT 'client', id, 'resync', ${run}::uuid FROM client
  `.execute(db)
  const queued = Number(result.numAffectedRows ?? 0)
  if (!queued) {
    await db.transaction().execute(async tx => {
      await sql`select pg_advisory_xact_lock(71800, 1)`.execute(tx)
      await sink.upsertBatch?.([])
    })
  } else {
    while (await drainLedgerBatch(db, sink, mask, run) === 'synced') { /* drain this run */ }
  }
  const resultCount = await db.selectFrom('sync_outbox').select(eb => eb.fn.countAll().as('count'))
    .where('resync_id', '=', run).where('status', '=', 'pending').executeTakeFirstOrThrow()
  return { queued, pending: Number(resultCount.count) }
}
