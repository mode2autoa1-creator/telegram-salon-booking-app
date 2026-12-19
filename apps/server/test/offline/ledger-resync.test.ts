import type pg from 'pg'
import { expect, it, vi } from 'vitest'
import { database } from '../../src/db'
import { resyncLedger } from '../../src/ledger-resync'

it('enqueues every booking and client for one run, then drains that run through the batch writer', async () => {
  const clientId = '00000000-0000-4000-8000-000000000001'
  const jobId = '00000000-0000-4000-8000-000000000002'
  let runId: string | undefined
  let done = false
  const query = vi.fn(async (text: string, args: readonly unknown[]) => {
    if (text.includes('INSERT INTO sync_outbox')) {
      expect(text).toMatch(/FROM appointment\s+UNION ALL\s+SELECT 'client'.*FROM client/s)
      expect(args[0]).toEqual(args[1])
      runId = String(args[0])
      return { command: 'INSERT', rowCount: 1 }
    }
    if (/^(begin|commit|rollback)$/.test(text) || text.includes('pg_advisory_xact_lock')) return { rows: [] }
    if (text.includes('from "sync_outbox"') && text.includes('for update')) {
      expect(args).toContain(runId)
      return { rows: done ? [] : [{ id: jobId, entity_id: clientId, entity: 'client' }] }
    }
    if (text.includes('from "client"')) {
      return { rows: [{ id: clientId, name: 'Demo', phone: '+12025550100', no_show_count: 0, username: null, telegram_id: null }] }
    }
    if (text.includes('from "appointment"')) return { rows: [{ count: '0', last: null }] }
    if (text.includes('from "sheet_rows"')) return { rows: [] }
    if (text.startsWith('update "sync_outbox"')) {
      expect(args).toEqual(['done', jobId])
      done = true
      return { command: 'UPDATE', rowCount: 1 }
    }
    if (text.startsWith('insert into "ledger_sync_state"')) return { command: 'INSERT', rowCount: 1 }
    if (text.includes('from "sync_outbox"')) {
      expect(args).toEqual([runId, 'pending'])
      return { rows: [{ count: done ? '0' : '1' }] }
    }
    throw new Error('Unexpected query: ' + text)
  })
  const client = { query, release() {} }
  const db = database({ connect: async () => client, end: async () => {} } as unknown as pg.Pool)
  const upsert = vi.fn()
  const upsertBatch = vi.fn()
  try {
    expect(await resyncLedger(db, { upsert, upsertBatch }, true)).toEqual({ queued: 1, pending: 0 })
    expect(upsertBatch).toHaveBeenCalledExactlyOnceWith(
      [{ appointment: null, client: [clientId, 'Demo', '••••0100', null, 0, 0, null] }], new Map())
    expect(upsert).not.toHaveBeenCalled()
  } finally { await db.destroy() }
})
