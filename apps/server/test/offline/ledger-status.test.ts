import type pg from 'pg'
import { expect, it, vi } from 'vitest'
import { createApp } from '../../src/app'
import { database } from '../../src/db'

it('gates ledger status to the owner and returns the configured link plus queue and sync state', async () => {
  const timestamp = new Date('2026-11-30T12:00:00Z')
  const query = vi.fn(async (text: string, args: readonly unknown[]) => {
    if (text.includes('from "staff"')) return { rows: args[0] === '2' ? [{ id: 'staff-id' }] : [] }
    if (text.includes('from "sync_outbox"')) {
      expect(text).toContain('count(*) filter(where "attempts" >')
      expect(args).toEqual([0, 'pending'])
      return { rows: [{ pending: '4', errors: '2' }] }
    }
    if (text.includes('from "ledger_sync_state"')) {
      expect(args).toEqual(['google:fake-id'])
      return { rows: [{ last_success_at: timestamp, last_error_at: timestamp, last_error: 'Google Sheets returned HTTP 503' }] }
    }
    throw new Error('Unexpected query')
  })
  const client = { query, release() {} }
  const db = database({ connect: async () => client, end: async () => {} } as unknown as pg.Pool)
  const app = createApp(db, { env: {
    LOG_LEVEL: 'silent', NODE_ENV: 'development', ALLOW_DEV_AUTH: '1', OWNER_TELEGRAM_IDS: '3',
    LEDGER_SINK: 'google', GOOGLE_SHEETS_SPREADSHEET_ID: 'fake-id', GOOGLE_SERVICE_ACCOUNT_KEY_FILE: 'unused-key.json'
  } })
  const url = '/api/admin/ledger-status'
  async function request(telegramId: number) {
    const login = await app.inject({ method: 'POST', url: '/api/auth/dev', payload: { telegramId } })
    return app.inject({ url, headers: { authorization: 'Bearer ' + login.json().token } })
  }
  try {
    expect((await app.inject({ url })).statusCode).toBe(401)
    expect((await request(1)).statusCode).toBe(403)
    expect((await request(2)).statusCode).toBe(403)
    expect(query).toHaveBeenCalledTimes(2)
    const response = await request(3)
    expect(response.statusCode).toBe(200)
    expect(response.headers['cache-control']).toBe('no-store')
    expect(response.json()).toEqual({
      sink: 'google', localPath: null, spreadsheetUrl: 'https://docs.google.com/spreadsheets/d/fake-id/edit',
      pending: 4, errors: 2, lastSuccessAt: timestamp.toISOString(), lastErrorAt: timestamp.toISOString(),
      lastError: 'Google Sheets returned HTTP 503'
    })
  } finally {
    await app.close()
    await db.destroy()
  }
})
