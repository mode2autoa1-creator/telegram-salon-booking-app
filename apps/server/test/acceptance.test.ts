import { randomUUID } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import type { BookingInput, Receipt } from '@app/shared'
import { statuses, workingIntervals } from '@app/shared'
import ExcelJS from 'exceljs'
import { DateTime } from 'luxon'
import { runner } from 'node-pg-migrate'
import pg from 'pg'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { populateDemo } from '../scripts/demo-fixture'
import type { createApp } from '../src/app'
import en from '../src/bot/i18n/en'
import { loadEnvironment, root } from '../src/config'
import { database, type Database } from '../src/db'
import { bookingColumns, clientColumns, drainLedgerBatch, LocalFileSink, type LedgerSink } from '../src/ledger'
import { sweepExpired } from '../src/workers'
import { fakeSheets } from './support/fake-sheets'

const dev = { NODE_ENV: 'development', ALLOW_DEV_AUTH: '1', LOG_LEVEL: 'silent' }
const ids = { client: 4503599627370601, other: 4503599627370602, staff: 4503599627370501,
  berlin: 4503599627370502, owner: 4503599627370599 }
const fixture = (suffix: string) => '00000000-0000-4000-8000-000000000' + suffix
const mira = fixture('001'), berlin = fixture('002'), manicure = fixture('011'), lashes = fixture('016')
const polishNotification = 'Twoja wizyta została utworzona.'

describe('acceptance with Demo Beauty Studio', () => {
  const schema = 'accept_test_' + randomUUID().replaceAll('-', '')
  let admin: pg.Client, pool: pg.Pool, db: Database, app: ReturnType<typeof createApp>, directory: string
  let createdSchema = false
  let monday: DateTime, now: Date
  const sessions: Record<string, string> = {}

  beforeAll(async () => {
    const connectionString = loadEnvironment()
    admin = new pg.Client({ connectionString, connectionTimeoutMillis: 3000 })
    try {
      await admin.connect()
    } catch {
      throw new Error('Acceptance PostgreSQL connection failed')
    }
    await admin.query('CREATE SCHEMA ' + schema)
    createdSchema = true
    await runner({
      dbClient: admin, dir: resolve(root, 'apps/server/migrations'), direction: 'up', schema: [schema, 'public'],
      migrationsSchema: schema, migrationsTable: 'pgmigrations', singleTransaction: true, log: () => {}
    })
    pool = new pg.Pool({ connectionString, options: '-c search_path=' + schema + ',public' })
    db = database(pool)
    directory = await mkdtemp(join(tmpdir(), 'booking-acceptance-'))
    const locales = await mkdtemp(join(directory, 'locales-'))
    const pl = { ...en, notification: { ...en.notification, created: { ...en.notification.created, client: polishNotification } } }
    await writeFile(join(locales, 'pl.mjs'), 'export default ' + JSON.stringify(pl))
    vi.stubEnv('BOT_LOCALES_DIR', locales)
    const { createApp } = await import('../src/app')
    app = createApp(db, { clock: () => now, env: { ...dev, OWNER_TELEGRAM_IDS: String(ids.owner), SESSION_TTL_MIN: '100000' } })
  })

  beforeEach(async () => {
    const client = await pool.connect()
    try {
      await client.query('BEGIN')
      await client.query(`SET LOCAL search_path = ${schema}, public`)
      await client.query(`TRUNCATE ${[
        'ledger_sync_state', 'sheet_rows', 'audit_log', 'sync_outbox', 'payment', 'reminder', 'staff_notification', 'staff_digest',
        'time_off', 'appointment_service', 'appointment', 'client', 'working_hours', 'staff_service', 'service', 'staff', 'settings', 'business'
      ].map(table => schema + '.' + table).join(', ')}`)
      await populateDemo(client)
      const { rows: [seed] } = await client.query<{ seeded_at: Date }>('SELECT now() AS seeded_at')
      monday = DateTime.fromJSDate(seed!.seeded_at, { zone: 'Europe/Kyiv' }).startOf('week')
      now = monday.plus({ hours: 8 }).toJSDate()
      await client.query('COMMIT')
    } catch (error) {
      await client.query('ROLLBACK')
      throw error
    } finally {
      client.release()
    }
    for (const [who, telegramId] of Object.entries(ids)) {
      const result = await app.inject({ method: 'POST', url: '/api/auth/dev', payload: { telegramId } })
      expect(result.statusCode).toBe(200)
      sessions[who] = result.json().token
    }
  })

  afterAll(async () => {
    await app?.close()
    vi.unstubAllEnvs()
    await db?.destroy()
    if (directory) await rm(directory, { recursive: true, force: true })
    try {
      if (createdSchema) await admin.query('DROP SCHEMA ' + schema + ' CASCADE')
    } finally {
      await admin?.end()
    }
  })

  const when = (day: number, hour: number, zone = 'Europe/Kyiv') =>
    monday.setZone(zone, { keepLocalTime: true }).plus({ days: day, hours: hour }).toUTC().toISO()!
  const call = (who: keyof typeof ids, method: 'GET' | 'POST' | 'PATCH', route: string, payload?: object) =>
    app.inject({ method, url: '/api' + route, headers: { authorization: 'Bearer ' + sessions[who] }, payload })
  const input = (over: Partial<BookingInput> = {}): BookingInput => ({
    staffId: mira, serviceIds: [manicure], startAt: when(2, 10), idempotency_key: randomUUID(),
    name: 'Nova Demo', phone: '+12025550101', consent: true, language: 'uk', timezone: 'Europe/Kyiv', ...over
  })
  const book = async (who: 'client' | 'other' = 'client', over?: Partial<BookingInput>) => {
    const response = await call(who, 'POST', '/appointments', input(over))
    expect(response.statusCode).toBe(201)
    return response.json<Receipt>()
  }
  const change = (who: keyof typeof ids, id: string, action: string, payload?: object) =>
    call(who, 'POST', '/appointments/' + id + '/' + action, payload)
  const drain = async (sink: LedgerSink) => {
    let result: Awaited<ReturnType<typeof drainLedgerBatch>>
    do { result = await drainLedgerBatch(db, sink) } while (result === 'synced')
    expect(result).toBe('idle')
  }
  const workbook = async (sink: LocalFileSink) => {
    const book = new ExcelJS.Workbook()
    await book.xlsx.readFile(sink.path)
    return book
  }
  const visitRow = async (sink: LocalFileSink, id: string) => {
    const sheet = (await workbook(sink)).getWorksheet('Записи')!
    const index = sheet.getColumn(1).values.indexOf(id)
    expect(index).toBeGreaterThan(1)
    return sheet.getRow(index)
  }

  it('[seed] fixture covers statuses, two languages, reserved identities and Berlin DST', async () => {
    const staff = await db.selectFrom('staff').select(['id', 'timezone', 'telegram_id']).execute()
    expect(staff).toHaveLength(2)
    expect(staff.find(member => member.id === berlin)?.timezone).toBe('Europe/Berlin')
    const services = await db.selectFrom('service').selectAll().execute()
    expect(services).toHaveLength(6)
    expect(new Set(services.map(service => service.category_id)).size).toBe(3)
    for (const service of services) expect(service.name).toMatchObject({ uk: expect.any(String), en: expect.any(String) })
    expect(services.filter(service => service.deposit_type !== 'none')).toHaveLength(1)
    const clients = await db.selectFrom('client').select(['phone', 'telegram_id', 'no_show_count']).execute()
    expect(clients.every(client => /^\+120255501\d{2}$/.test(client.phone))).toBe(true)
    expect([...staff, ...clients].every(person => !person.telegram_id || BigInt(person.telegram_id) >= 2n ** 52n)).toBe(true)
    expect(clients.some(client => client.no_show_count > 0)).toBe(true)
    const visits = await db.selectFrom('appointment').select(['status', 'source', 'channel']).execute()
    expect(visits).toHaveLength(12)
    expect([...new Set(visits.map(row => row.status))].sort()).toEqual([...statuses].sort())
    expect(visits.filter(visit => visit.source === 'manual').map(visit => visit.channel).sort()).toEqual(['instagram', 'phone', 'walk_in'])
    expect(await db.selectFrom('time_off').select('id').execute()).toHaveLength(2)

    const hours = await db.selectFrom('working_hours').select(['weekday', 'start_time as start', 'end_time as end'])
      .where('staff_id', '=', berlin).orderBy('start_time').execute()
    const before = workingIntervals(hours, { from: '2027-03-27', to: '2027-03-27' }, 'Europe/Berlin')
    const after = workingIntervals(hours, { from: '2027-03-29', to: '2027-03-29' }, 'Europe/Berlin')
    expect(before.map(range => new Date(range.start).toISOString())).toEqual(['2027-03-27T08:00:00.000Z', '2027-03-27T13:00:00.000Z'])
    expect(after.map(range => new Date(range.start).toISOString())).toEqual(['2027-03-29T07:00:00.000Z', '2027-03-29T12:00:00.000Z'])
  })

  it('[i18n] stores Polish in enabled_languages and sends the new language from the file', async () => {
    const settings = await call('owner', 'PATCH', '/admin/settings', { business: { enabled_languages: ['uk', 'en', 'pl'] } })
    expect(settings.statusCode).toBe(200)
    expect(await db.selectFrom('business').select('enabled_languages').executeTakeFirst())
      .toEqual({ enabled_languages: ['uk', 'en', 'pl'] })
    const visit = await book('client', { language: 'pl' })
    const { TelegramNotifier } = await import('../src/notifier')
    const send = vi.fn(async () => 'sent' as const)
    const notifier = new TelegramNotifier(db, send, app.log, true)
    notifier.created(visit)
    await notifier.flush()
    expect(send.mock.calls).toEqual([[String(ids.client), polishNotification]])
  })

  it('[2] competing clients get one booking and one slot_taken', async () => {
    const responses = await Promise.all([
      call('client', 'POST', '/appointments', input()),
      call('other', 'POST', '/appointments', input({ name: 'Sola Demo', phone: '+12025550102' }))
    ])
    expect(responses.map(response => response.statusCode).sort()).toEqual([201, 409])
    expect(responses.find(response => response.statusCode === 409)!.json().error.code).toBe('slot_taken')
    const matches = await db.selectFrom('appointment').select('id').where('staff_id', '=', mira)
      .where('start_at', '=', new Date(when(2, 10))).execute()
    expect(matches).toHaveLength(1)
  })

  it('[3] the same XLSX row follows creation, rescheduling and cancellation; completed status is written', async () => {
    const sink = new LocalFileSink(join(directory, 'changes.xlsx'))
    const first = await book()
    await drain(sink)
    const initial = await visitRow(sink, first.id)
    expect(initial.getCell(6).value).toBe(when(2, 10))
    expect(initial.getCell(14).value).toBe('confirmed')

    expect((await change('client', first.id, 'reschedule', { startAt: when(2, 14) })).statusCode).toBe(200)
    await drain(sink)
    const moved = await visitRow(sink, first.id)
    expect(moved.number).toBe(initial.number)
    expect(moved.getCell(6).value).toBe(when(2, 14))
    expect((await change('client', first.id, 'cancel')).statusCode).toBe(200)
    const second = await book()
    now = new Date(when(2, 11))
    expect((await change('staff', second.id, 'transition', { action: 'complete' })).statusCode).toBe(200)
    await drain(sink)
    const cancelled = await visitRow(sink, first.id)
    expect(cancelled.number).toBe(initial.number)
    expect(cancelled.getCell(14).value).toBe('cancelled_by_client')
    expect((await visitRow(sink, second.id)).getCell(14).value).toBe('completed')
    expect((await workbook(sink)).getWorksheet('Записи')!.rowCount).toBe(15)
  })

  it('[5] client cannot cancel or move inside the window and can do both outside it', async () => {
    const near = await book('client', { startAt: when(0, 11) })
    const far = await book()
    for (const result of [await change('client', near.id, 'cancel'),
      await change('client', near.id, 'reschedule', { startAt: when(2, 14) })]) {
      expect(result.statusCode).toBe(403)
      expect(result.json().error.code).toBe('cancel_window_closed')
    }
    expect((await change('client', far.id, 'reschedule', { startAt: when(2, 14) })).statusCode).toBe(200)
    expect((await change('client', far.id, 'cancel')).statusCode).toBe(200)
  })

  it('[6] deposits hold the slot and support claim, approval, rejection and expiry', async () => {
    const slot = (hour: number) => ({ staffId: berlin, serviceIds: [lashes], startAt: when(2, hour, 'Europe/Berlin') })
    const [approved, rejected, expired] = [await book('client', slot(10)), await book('client', slot(14)), await book('client', slot(16))]
    expect([approved.status, rejected.status, expired.status]).toEqual(['held', 'held', 'held'])
    expect((await call('other', 'POST', '/appointments', input(slot(10)))).statusCode).toBe(409)
    for (const visit of [approved, rejected])
      expect((await change('client', visit.id, 'claim-payment')).json()).toMatchObject({ action: 'payment_claimed' })
    now = new Date(+now + 20 * 60000)
    await sweepExpired(db, app.getDecorator('bookingNotifier'), now)
    expect(await db.selectFrom('appointment').select('status').where('id', '=', expired.id).executeTakeFirst())
      .toEqual({ status: 'expired' })
    expect((await change('berlin', approved.id, 'transition', { action: 'confirm' })).json()).toMatchObject({ status: 'confirmed' })
    expect((await change('berlin', rejected.id, 'transition', { action: 'decline', reason: 'Demo' })).json())
      .toMatchObject({ status: 'cancelled_by_staff' })
    for (const [visit, status] of [[approved, 'confirmed'], [rejected, 'failed'], [expired, 'failed']] as const) {
      expect(await db.selectFrom('payment').select('status').where('appointment_id', '=', visit.id).executeTakeFirst()).toEqual({ status })
    }
    expect((await book('other', slot(14))).status).toBe('held')
    expect((await book('other', slot(16))).status).toBe('held')
  })

  it('[7] a master books a non-Telegram client and blocks the slot', async () => {
    const result = await call('staff', 'POST', '/appointments/manual', {
      staffId: mira, startAt: when(2, 10), serviceIds: [manicure], phone: '+12025550149', name: 'Vela Demo', channel: 'instagram'
    })
    expect(result.statusCode).toBe(201)
    expect(await db.selectFrom('appointment as a').innerJoin('client as c', 'c.id', 'a.client_id')
      .select(['a.status', 'a.source', 'a.channel', 'c.telegram_id']).where('a.id', '=', result.json().id).executeTakeFirst())
      .toEqual({ status: 'confirmed', source: 'manual', channel: 'instagram', telegram_id: null })
    expect((await call('other', 'POST', '/appointments', input())).statusCode).toBe(409)
  })

  it('[9] bookings continue during a Google Sheets outage and retry without duplicate rows', async () => {
    const sheets = fakeSheets({ Записи: [bookingColumns], Клиенты: [clientColumns] })
    sheets.failWith((path, written) => !written && path === '/values:batchGet' ? new Response(null, { status: 503 }) : undefined)
    expect(await drainLedgerBatch(db, sheets.sink)).toBe('failed')
    const visit = await book()
    expect(await db.selectFrom('sync_outbox').select('status').where('attempts', '=', 1).execute()).toHaveLength(12)
    expect(await db.selectFrom('sync_outbox').select('status').where('entity_id', '=', visit.id).executeTakeFirst())
      .toEqual({ status: 'pending' })
    sheets.failWith(undefined)
    await db.updateTable('sync_outbox').set({ next_attempt_at: new Date(0) }).execute()
    await drain(sheets.sink)
    const rows = sheets.sheets.get('Записи')!.slice(1)
    expect(rows).toHaveLength(13)
    expect(new Set(rows.map(row => row[0])).size).toBe(13)
    expect(rows.find(row => row[0] === visit.id)?.[13]).toBe('confirmed')
  })

  it('[10] status counts, revenue, no-show rate and repeat clients match XLSX', async () => {
    const extra = await book()
    now = new Date(when(2, 11))
    expect((await change('staff', extra.id, 'transition', { action: 'complete' })).statusCode).toBe(200)
    const sink = new LocalFileSink(join(directory, 'statistics.xlsx'))
    await drain(sink)

    const result = await call('owner', 'GET', '/stats?from=' + monday.minus({ days: 7 }).toISODate() +
      '&to=' + monday.plus({ days: 13 }).toISODate())
    expect(result.statusCode).toBe(200)
    const report = result.json()
    const bookFile = await workbook(sink)
    const counts = Object.fromEntries(statuses.map(status => [status, 0]))
    const revenue: Record<string, number> = {}
    bookFile.getWorksheet('Записи')!.eachRow((row, index) => {
      if (index === 1) return
      const status = String(row.getCell(14).value)
      counts[status] = (counts[status] ?? 0) + 1
      if (status === 'completed') {
        const currency = String(row.getCell(11).value)
        revenue[currency] = (revenue[currency] ?? 0) + Math.round(Number(row.getCell(10).value) * 100)
      }
    })
    let repeatClients = 0
    bookFile.getWorksheet('Клиенты')!.eachRow((row, index) => {
      if (index > 1 && Number(row.getCell(5).value) >= 2) repeatClients++
    })
    expect(counts).toMatchObject({ completed: 3, no_show: 1 })
    expect(repeatClients).toBe(1)
    expect(report).toMatchObject({ statusCounts: counts, revenue: revenue.UAH, revenueByCurrency: revenue, repeatClients,
      noShowRate: counts.no_show! / (counts.no_show! + counts.completed!) })
  })
})

it('[11] dev login is disabled unless both dev flags are set', async () => {
  const { createApp } = await import('../src/app')
  for (const env of [{}, { NODE_ENV: 'development' }, { ALLOW_DEV_AUTH: '1' },
    { NODE_ENV: 'production', ALLOW_DEV_AUTH: '1' }, dev]) {
    const app = createApp({} as Database, { env: { LOG_LEVEL: 'silent', ...env } })
    try {
      const response = await app.inject({ method: 'POST', url: '/api/auth/dev', payload: { telegramId: ids.client } })
      expect(response.statusCode).toBe(env === dev ? 200 : 404)
      if (env !== dev) expect((await app.inject({ url: '/api/me' })).statusCode).toBe(401)
    } finally {
      await app.close()
    }
  }
})
