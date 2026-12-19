import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import pg from 'pg'
import { runner } from 'node-pg-migrate'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { readFile } from 'node:fs/promises'
import ExcelJS from 'exceljs'
import type { BookingInput } from '@app/shared'
import { loadEnvironment, root } from '../src/config'
import { database, type Database } from '../src/db'
import { createApp } from '../src/app'
import { bookingColumns, clientColumns, drainLedgerBatch, LocalFileSink, syncNext } from '../src/ledger'
import { fakeSheets } from './support/fake-sheets'
import { resyncLedger } from '../src/ledger-resync'
import { upsertTelegramProfile } from '../src/bot/profile'
import { sweepExpired } from '../src/workers'
import { LogNotifier } from '../src/notifier'
import { botData } from '../src/bot/data'
import { bookingCallback } from '../src/bot/callbacks'
import { botText } from '../src/bot/i18n'
import { telegramBot, telegramDelivery } from '../src/bot/telegram'
import { sendDigests } from '../src/digest'
import { sendNextReminder } from '../src/reminders'
import { sendNextStaffNotification } from '../src/staff-notifications'
import { initDataHash } from '../src/initdata'

const schema = 'core_test_' + randomUUID().replaceAll('-', '')
const mira = '00000000-0000-4000-8000-000000000001'
const lina = '00000000-0000-4000-8000-000000000002'
const manicure = '00000000-0000-4000-8000-000000000011'
const polish = '00000000-0000-4000-8000-000000000012'
const IDS = { client: 710000001, client2: 710000002, staff: 720000001, staff2: 720000002, owner: 730000001 }
let now = new Date('2026-11-30T06:00:00Z') // Monday 08:00 in Kyiv
const clock = () => now
let admin: pg.Client, pool: pg.Pool, db: Database, app: ReturnType<typeof createApp>, seed: string, createdSchema = false
const tokens: Record<string, string> = {}
const notices: string[] = []

beforeAll(async () => {
  const connectionString = process.env.DATABASE_URL ?? loadEnvironment()
  admin = new pg.Client({ connectionString })
  await admin.connect()
  await admin.query('CREATE SCHEMA ' + schema)
  createdSchema = true
  await runner({
    dbClient: admin, dir: resolve(root, 'apps/server/migrations'), direction: 'up', schema: [schema, 'public'],
    migrationsSchema: schema, migrationsTable: 'pgmigrations', singleTransaction: true, log: () => { }
  })
  pool = new pg.Pool({ connectionString, options: '-c search_path=' + schema + ',public' })
  db = database(pool)
  seed = await readFile(new URL('../src/seed.sql', import.meta.url), 'utf8')
  const notifier = {
    created: () => { notices.push('created') },
    changed: (e: { action: string; status: string }) => { notices.push(e.action + ':' + e.status) }
  }
  app = createApp(db, { clock, notifier, env: { NODE_ENV: 'development', ALLOW_DEV_AUTH: '1', LOG_LEVEL: 'silent', OWNER_TELEGRAM_IDS: String(IDS.owner), SESSION_TTL_MIN: '100000', RATE_LIMIT_MAX: '100000' } })
  for (const [name, telegramId] of Object.entries(IDS)) {
    tokens[name] = (await app.inject({ method: 'POST', url: '/api/auth/dev', payload: { telegramId } })).json().token
  }
})
beforeEach(async () => {
  now = new Date('2026-11-30T06:00:00Z')
  notices.length = 0
  await pool.query('TRUNCATE ' + ['ledger_sync_state', 'sheet_rows', 'audit_log', 'sync_outbox', 'payment', 'reminder', 'staff_notification', 'staff_digest', 'time_off', 'appointment_service', 'appointment', 'client',
    'working_hours', 'staff_service', 'service', 'staff', 'settings', 'business'].map(t => schema + '.' + t).join(','))
  await pool.query(seed)
  await pool.query(`UPDATE staff SET telegram_id = ${IDS.staff} WHERE id = '${mira}'`)
  await pool.query(`UPDATE staff SET telegram_id = ${IDS.staff2} WHERE id = '${lina}'`)
})
afterAll(async () => {
  await app?.close(); await db?.destroy()
  try { if (createdSchema) await admin.query('DROP SCHEMA ' + schema + ' CASCADE') } finally { await admin?.end() }
})

const call = (who: keyof typeof IDS, method: 'GET' | 'POST' | 'DELETE' | 'PATCH' | 'PUT', url: string, payload?: unknown) =>
  app.inject({ method, url: '/api' + url, headers: { authorization: 'Bearer ' + tokens[who] }, payload: payload as never })
const input = (startAt: string, over: Partial<BookingInput> = {}): BookingInput => ({
  staffId: mira, serviceIds: [manicure], startAt, idempotency_key: randomUUID(), name: 'Demo', phone: '+12025550100',
  language: 'uk', timezone: 'Europe/Kyiv', consent: true, ...over
})
// Far enough in the future to be outside the 12 h cancellation window: Wednesday 10:00 Kyiv.
const FAR = '2026-12-02T08:00:00.000Z'
const FAR2 = '2026-12-02T10:00:00.000Z'
const book = async (who: keyof typeof IDS, startAt = FAR, over: Partial<BookingInput> = {}) => {
  const res = await call(who, 'POST', '/appointments', input(startAt, over))
  expect(res.statusCode).toBe(201)
  return res.json() as { id: string; status: string }
}
const status = async (id: string) => (await db.selectFrom('appointment').select('status').where('id', '=', id).executeTakeFirstOrThrow()).status

// ---------------------------------------------------------------- roles and rights
it('roles come from the verified Telegram ID on every request', async () => {
  expect((await call('client', 'GET', '/me')).json()).toEqual({ role: 'client', staffId: null })
  expect((await call('staff', 'GET', '/me')).json()).toEqual({ role: 'staff', staffId: mira })
  expect((await call('owner', 'GET', '/me')).json().role).toBe('owner')
  await pool.query(`UPDATE staff SET telegram_id = ${IDS.owner} WHERE id = '${lina}'`) // the owner may also be a master
  expect((await call('owner', 'GET', '/me')).json()).toEqual({ role: 'owner', staffId: lina })
})
it('a client sees only their own bookings and cannot use team actions', async () => {
  const a = await book('client'), b = await book('client2', FAR2)
  const mineA = (await call('client', 'GET', '/appointments/mine')).json().appointments
  expect(mineA.map((x: { id: string }) => x.id)).toEqual([a.id])
  expect(mineA[0].client).toBeUndefined()
  expect((await call('client', 'GET', '/schedule?from=2026-12-01&to=2026-12-31')).statusCode).toBe(403)
  expect((await call('client', 'POST', `/appointments/${a.id}/transition`, { action: 'complete' })).statusCode).toBe(403)
  expect((await call('client', 'POST', '/appointments/manual', {})).statusCode).toBe(403)
  // foreign booking: 404, not 403 (no ID probing)
  expect((await call('client', 'POST', `/appointments/${b.id}/cancel`, {})).statusCode).toBe(404)
  expect((await call('client', 'POST', `/appointments/${b.id}/reschedule`, { startAt: FAR })).statusCode).toBe(404)
  expect((await app.inject({ url: '/api/appointments/mine' })).statusCode).toBe(401)
})
it('staff see only their own schedule and clients; the owner sees everything', async () => {
  await book('client', FAR, { staffId: mira }); await book('client2', FAR, { staffId: lina })
  const range = '/schedule?from=2026-12-01&to=2026-12-31'
  const staff = (await call('staff', 'GET', range)).json().appointments
  expect(staff).toHaveLength(1)
  expect(staff[0].staff.id).toBe(mira)
  expect(staff[0].client.phone).toBe('+12025550100')
  expect((await call('owner', 'GET', range)).json().appointments).toHaveLength(2)
  expect((await call('staff', 'GET', range + '&staffId=' + lina)).statusCode).toBe(404)
  const other = (await call('owner', 'GET', range + '&staffId=' + lina)).json().appointments[0]
  expect((await call('staff', 'POST', `/appointments/${other.id}/transition`, { action: 'confirm' })).statusCode).toBe(404)
})

// ---------------------------------------------------------------- transitions through the API
it('staff confirm, complete only after start; wrong actor and wrong expected status are refused', async () => {
  await db.updateTable('settings').set({ auto_confirm: false }).execute()
  const a = await book('client')
  expect(a.status).toBe('pending')
  expect((await call('client', 'POST', `/appointments/${a.id}/transition`, { action: 'confirm' })).statusCode).toBe(403)
  expect((await call('staff', 'POST', `/appointments/${a.id}/transition`, { action: 'confirm', expectedStatus: 'held' })).statusCode).toBe(409)
  expect((await call('staff', 'POST', `/appointments/${a.id}/transition`, { action: 'confirm' })).json()).toMatchObject({ status: 'confirmed' })
  expect((await call('staff', 'POST', `/appointments/${a.id}/transition`, { action: 'complete' })).json()).toEqual({ error: { code: 'invalid_transition' } })
  now = new Date('2026-12-02T09:00:00Z')
  expect((await call('staff', 'POST', `/appointments/${a.id}/transition`, { action: 'complete' })).json()).toMatchObject({ status: 'completed' })
  expect((await call('staff', 'POST', `/appointments/${a.id}/transition`, { action: 'no_show' })).json()).toMatchObject({ status: 'no_show' })
  expect((await db.selectFrom('client').select('no_show_count').executeTakeFirstOrThrow()).no_show_count).toBe(1)
  now = new Date('2026-12-05T09:00:00Z') // correction window (48 h) is over
  expect((await call('staff', 'POST', `/appointments/${a.id}/transition`, { action: 'complete' })).statusCode).toBe(409)
  expect(notices).toContain('transition:confirmed')
})
it('decline needs a reason and frees the slot; the audit trail records who did what', async () => {
  await db.updateTable('settings').set({ auto_confirm: false }).execute()
  const a = await book('client')
  expect((await call('staff', 'POST', `/appointments/${a.id}/transition`, { action: 'decline' })).statusCode).toBe(400)
  expect((await call('staff', 'POST', `/appointments/${a.id}/transition`, { action: 'decline', reason: 'call +12025550100' }))
    .json()).toMatchObject({ status: 'cancelled_by_staff', reason: 'call +12025550100' })
  await book('client2') // the same slot is free again
  const log = await db.selectFrom('audit_log').select(['actor_telegram_id', 'details']).where('entity_id', '=', a.id)
    .where('action', '=', 'appointment.transition').executeTakeFirstOrThrow()
  expect(log).toEqual({ actor_telegram_id: String(IDS.staff), details: {
    from: 'pending', to: 'cancelled_by_staff', reasonProvided: true, paymentStatus: 'none'
  } })
})

// ---------------------------------------------------------------- cancellation window
it('client cancellation respects cancel_window_hours and shows the master contact when closed', async () => {
  const near = await book('client', '2026-11-30T12:00:00.000Z') // 6 h ahead: inside the 12 h window
  const closed = await call('client', 'POST', `/appointments/${near.id}/cancel`, {})
  expect(closed.statusCode).toBe(403)
  expect(closed.json().error).toMatchObject({ code: 'cancel_window_closed', contact: { url: 'tg://user?id=' + IDS.staff } })
  expect((await call('staff', 'POST', `/appointments/${near.id}/cancel`, { reason: 'ill' })).json()).toMatchObject({ status: 'cancelled_by_staff' })
  const far = await book('client')
  expect((await call('client', 'POST', `/appointments/${far.id}/cancel`, {})).json()).toMatchObject({ status: 'cancelled_by_client' })
  await book('client2') // freed
})

// ---------------------------------------------------------------- reschedule
it('reschedule keeps the id, frees the old slot, occupies the new one and rebuilds reminders', async () => {
  const a = await book('client')
  const before = await db.selectFrom('reminder').select('send_at').where('appointment_id', '=', a.id).execute()
  expect(before.length).toBeGreaterThan(0)
  const moved = await call('client', 'POST', `/appointments/${a.id}/reschedule`, { startAt: FAR2 })
  expect(moved.json()).toMatchObject({ id: a.id, startAt: FAR2, status: 'confirmed' })
  expect(await db.selectFrom('appointment').select('id').execute()).toHaveLength(1)
  const after = await db.selectFrom('reminder').select('send_at').where('appointment_id', '=', a.id).execute()
  expect(after.map(r => +r.send_at).sort()).toEqual([+new Date(FAR2) - 1440 * 60000, +new Date(FAR2) - 120 * 60000].sort())
  await book('client2', FAR) // the old slot is free
  expect((await call('client2', 'POST', '/appointments', input(FAR2))).statusCode).toBe(409) // the new one is taken
  const hist = await db.selectFrom('audit_log').select('details').where('entity_id', '=', a.id).where('action', '=', 'appointment.reschedule').executeTakeFirstOrThrow()
  expect(hist.details).toMatchObject({ newStart: FAR2 })
})
it('a client moving a confirmed visit goes back to pending when auto_confirm is off; staff keep the status', async () => {
  await db.updateTable('settings').set({ auto_confirm: false }).execute()
  const a = await book('client')
  await call('staff', 'POST', `/appointments/${a.id}/transition`, { action: 'confirm' })
  expect((await call('client', 'POST', `/appointments/${a.id}/reschedule`, { startAt: FAR2 })).json()).toMatchObject({ status: 'pending' })
  await call('staff', 'POST', `/appointments/${a.id}/transition`, { action: 'confirm' })
  expect((await call('staff', 'POST', `/appointments/${a.id}/reschedule`, { startAt: FAR })).json()).toMatchObject({ status: 'confirmed' })
})
it('reschedule onto an occupied slot, outside the window, or to the same time is refused', async () => {
  const a = await book('client'); await book('client2', FAR2)
  expect((await call('client', 'POST', `/appointments/${a.id}/reschedule`, { startAt: FAR2 })).statusCode).toBe(409)
  expect((await call('client', 'POST', `/appointments/${a.id}/reschedule`, { startAt: FAR })).statusCode).toBe(400)
  const near = await book('client', '2026-11-30T12:00:00.000Z', { staffId: lina })
  expect((await call('client', 'POST', `/appointments/${near.id}/reschedule`, { startAt: '2026-12-03T08:00:00.000Z' })).json().error.code).toBe('cancel_window_closed')
})

// ---------------------------------------------------------------- manual bookings and time off
it('a manual booking holds the slot for the app and the app holds it for manual bookings', async () => {
  const manual = await call('staff', 'POST', '/appointments/manual', { staffId: mira, startAt: FAR, name: 'Insta Client', phone: '+380 50 123 45 67', channel: 'instagram', serviceIds: [manicure] })
  expect(manual.statusCode).toBe(201)
  expect(manual.json()).toMatchObject({ status: 'confirmed' })
  expect((await call('client', 'POST', '/appointments', input(FAR))).statusCode).toBe(409) // the app cannot take it
  const free = (await call('client', 'GET', `/slots?staffId=${mira}&serviceIds=${manicure}&from=2026-12-02&to=2026-12-02`)).json().slots
  expect(free.some((s: { startAt: string }) => s.startAt === FAR)).toBe(false)
  await book('client', FAR2)
  expect((await call('staff', 'POST', '/appointments/manual', { staffId: mira, startAt: FAR2, name: 'X', phone: '+380501234568', channel: 'phone', serviceIds: [manicure] })).statusCode).toBe(409)
  const row = await db.selectFrom('appointment').select(['source', 'channel']).where('id', '=', manual.json().id).executeTakeFirstOrThrow()
  expect(row).toEqual({ source: 'manual', channel: 'instagram' })
})
it('manual bookings: custom segment, same phone reuses the client, ignore_rules bypasses notice only', async () => {
  const body = { staffId: mira, name: 'Walk In', phone: '+380509998877', channel: 'walk_in' }
  const custom = await call('staff', 'POST', '/appointments/manual', { ...body, startAt: FAR, segments: [{ serviceId: null, name: 'Спеціальна процедура', durationMin: 50, price: 90000, bufferMin: 10 }] })
  expect(custom.statusCode).toBe(201)
  expect(custom.json()).toMatchObject({ priceTotal: 90000, bufferMin: 10, segments: [{ serviceId: null, durationMin: 50 }] })
  await call('staff', 'POST', '/appointments/manual', { ...body, startAt: FAR2, serviceIds: [polish] })
  expect(await db.selectFrom('client').select('id').execute()).toHaveLength(1) // deduplicated by phone
  await db.updateTable('settings').set({ min_notice_hours: 3 }).execute()
  const soon = '2026-11-30T07:30:00.000Z' // 09:30 Kyiv, 90 min ahead: inside working hours but breaks min_notice_hours
  expect((await call('staff', 'POST', '/appointments/manual', { ...body, startAt: soon, serviceIds: [polish] })).statusCode).toBe(409)
  expect((await call('staff', 'POST', '/appointments/manual', { ...body, startAt: soon, serviceIds: [polish], ignore_rules: true })).statusCode).toBe(201)
  expect((await call('staff', 'POST', '/appointments/manual', { ...body, staffId: lina, startAt: FAR, serviceIds: [polish] })).statusCode).toBe(404) // staff cannot book others
  expect((await call('owner', 'POST', '/appointments/manual', { ...body, staffId: lina, startAt: FAR, serviceIds: [polish] })).statusCode).toBe(201)
})
it('time off removes slots, refuses to hide an active visit, and can be removed', async () => {
  const a = await book('client')
  const clash = await call('staff', 'POST', '/time-off', { staffId: mira, startAt: '2026-12-02T07:00:00.000Z', endAt: '2026-12-02T09:00:00.000Z' })
  expect(clash.json()).toEqual({ error: { code: 'conflicts_with_appointment' } })
  const ok = await call('staff', 'POST', '/time-off', { staffId: mira, startAt: '2026-12-02T10:00:00.000Z', endAt: '2026-12-02T12:00:00.000Z', reason: 'lunch' })
  expect(ok.statusCode).toBe(201)
  expect((await call('client', 'POST', '/appointments', input(FAR2))).statusCode).toBe(409)
  expect((await call('staff2', 'DELETE', `/time-off/${ok.json().id}`)).statusCode).toBe(404)
  expect((await call('staff', 'DELETE', `/time-off/${ok.json().id}`)).statusCode).toBe(204)
  await book('client2', FAR2)
  expect(a.id).toBeTruthy()
})

// ---------------------------------------------------------------- manual prepayment
it('prepayment: hold, "I paid" stops the timer, the master confirms or declines', async () => {
  await db.updateTable('service').set({ deposit_type: 'fixed', deposit_value: 10000 }).where('id', '=', manicure).execute()
  const a = await book('client')
  expect(a.status).toBe('held')
  expect((await call('client', 'POST', `/appointments/${a.id}/claim-payment`)).json()).toMatchObject({ action: 'payment_claimed' })
  now = new Date(+now + 3 * 3600000) // far beyond hold_minutes: a claimed hold must not expire
  expect(await sweepExpired(db, new LogNotifier({ info: () => { } } as never), now)).toBe(0)
  expect(await status(a.id)).toBe('held')
  expect((await call('staff', 'POST', `/appointments/${a.id}/transition`, { action: 'confirm' })).json()).toMatchObject({ status: 'confirmed' })
  expect((await db.selectFrom('payment').select('status').executeTakeFirstOrThrow()).status).toBe('confirmed')
  const b = await book('client2', FAR2)
  await call('client2', 'POST', `/appointments/${b.id}/claim-payment`)
  expect((await call('staff', 'POST', `/appointments/${b.id}/transition`, { action: 'decline', reason: 'no payment' })).json()).toMatchObject({ status: 'cancelled_by_staff' })
  expect((await db.selectFrom('payment').select('status').where('appointment_id', '=', b.id).executeTakeFirstOrThrow()).status).toBe('failed')
})

// ---------------------------------------------------------------- workers
it('the sweeper expires unpaid holds and silent pending visits, once, without duplicates', async () => {
  await db.updateTable('service').set({ deposit_type: 'fixed', deposit_value: 10000 }).where('id', '=', manicure).execute()
  const held = await book('client')
  await db.updateTable('settings').set({ auto_confirm: false }).execute()
  const pending = await book('client2', FAR2, { serviceIds: [polish] })
  expect(pending.status).toBe('pending')
  const notifier = new LogNotifier({ info: () => { } } as never)
  now = new Date(+now + 20 * 60000) // past hold_minutes (15)
  expect(await sweepExpired(db, notifier, now)).toBe(1)
  expect(await status(held.id)).toBe('expired')
  expect(await status(pending.id)).toBe('pending')
  const open = (await call('client', 'GET', `/slots?staffId=${mira}&serviceIds=${manicure}&from=2026-12-02&to=2026-12-02`)).json().slots
  expect(open.some((s: { startAt: string }) => s.startAt === FAR)).toBe(true) // the expired hold released its slot
  now = new Date('2026-12-02T12:00:00Z') // the pending visit started and nobody answered
  const [first, second] = await Promise.all([sweepExpired(db, notifier, now), sweepExpired(db, notifier, now)])
  expect(first + second).toBe(1)
  expect(await status(pending.id)).toBe('expired')
  expect(await sweepExpired(db, notifier, now)).toBe(0)
  expect((await db.selectFrom('payment').select('status').where('appointment_id', '=', held.id).executeTakeFirstOrThrow()).status).toBe('failed')
})
it('pending_timeout_hours expires a silent pending visit before it starts', async () => {
  await db.updateTable('settings').set({ auto_confirm: false, pending_timeout_hours: 24 }).execute()
  const a = await book('client')
  now = new Date(+now + 23 * 3600000)
  expect(await sweepExpired(db, new LogNotifier({ info: () => { } } as never), now)).toBe(0)
  now = new Date(+now + 2 * 3600000)
  expect(await sweepExpired(db, new LogNotifier({ info: () => { } } as never), now)).toBe(1)
  expect(await status(a.id)).toBe('expired')
})

// ---------------------------------------------------------------- races
it('two clients moving to the same slot at once: one succeeds, one gets 409', async () => {
  const a = await book('client'), b = await book('client2', FAR2)
  const target = '2026-12-02T13:00:00.000Z'
  const res = await Promise.all([call('client', 'POST', `/appointments/${a.id}/reschedule`, { startAt: target }),
    call('client2', 'POST', `/appointments/${b.id}/reschedule`, { startAt: target })])
  expect(res.map(r => r.statusCode).sort()).toEqual([200, 409])
  const at = await db.selectFrom('appointment').select('id').where('start_at', '=', new Date(target)).execute()
  expect(at).toHaveLength(1)
})
it('confirm and cancel of the same booking at once give exactly one outcome', async () => {
  await db.updateTable('settings').set({ auto_confirm: false }).execute()
  const a = await book('client')
  const res = await Promise.all([call('staff', 'POST', `/appointments/${a.id}/transition`, { action: 'confirm' }),
    call('client', 'POST', `/appointments/${a.id}/cancel`, {})])
  expect(res.filter(r => r.statusCode === 200)).toHaveLength(1)
  expect(res.filter(r => r.statusCode === 409)).toHaveLength(1)
  expect(['confirmed', 'cancelled_by_client']).toContain(await status(a.id))
})
it('manual booking and Mini App booking racing for one slot: one wins', async () => {
  const res = await Promise.all([
    call('client', 'POST', '/appointments', input(FAR)),
    call('staff', 'POST', '/appointments/manual', { staffId: mira, startAt: FAR, name: 'Phone Client', phone: '+380507776655', channel: 'phone', serviceIds: [manicure] })])
  expect(res.map(r => r.statusCode).sort()).toEqual([201, 409])
  expect(await db.selectFrom('appointment').select('id').execute()).toHaveLength(1)
})

// ---------------------------------------------------------------- ledger follows every change
it('the ledger row follows reschedule, status change and channel', async () => {
  const a = await book('client')
  await call('staff', 'POST', `/appointments/${a.id}/reschedule`, { startAt: FAR2 })
  await call('staff', 'POST', `/appointments/${a.id}/cancel`, { reason: 'x' })
  const dir = await mkdtemp(join(tmpdir(), 'booking-core-'))
  try {
    const path = join(dir, 'ledger.xlsx')
    const sink = new LocalFileSink(path)
    while (await syncNext(db, sink)) { /* drain */ }
    const book = new ExcelJS.Workbook()
    await book.xlsx.readFile(path)
    const sheet = book.getWorksheet('Записи')!
    expect(sheet.rowCount).toBe(2) // header + one row, never duplicated
    const row = sheet.getRow(2).values as unknown[]
    expect(row[1]).toBe(a.id)
    expect(row).toContain('cancelled_by_staff')
    expect(row).toContain('miniapp')
    expect(row).toContain(new Date(FAR2).toISOString())
  } finally { await rm(dir, { recursive: true, force: true }) }
})

// ---------------------------------------------------------------- verified Telegram login and staff invitations
const telegramToken = '123456:fake-telegram-token'
async function withTelegram(fn: (server: ReturnType<typeof createApp>) => Promise<void>) {
  const server = createApp(db, { clock, notifier: new LogNotifier(app.log), env: {
    LOG_LEVEL: 'silent', TELEGRAM_BOT_TOKEN: telegramToken, OWNER_TELEGRAM_IDS: String(IDS.owner),
    TELEGRAM_BOT_USERNAME: 'demo_booking_bot', TELEGRAM_MINIAPP_SHORT_NAME: 'book'
  } })
  try { await fn(server) } finally { await server.close() }
}

function telegramLogin(server: ReturnType<typeof createApp>, id: number, startParam?: string) {
  const fields = new URLSearchParams({
    auth_date: String(Math.floor(+now / 1000)),
    user: JSON.stringify({ id, first_name: 'Anna', last_name: 'Demo', username: 'tester', language_code: 'en-US' })
  })
  if (startParam) fields.set('start_param', startParam)
  fields.set('hash', initDataHash(fields.toString(), telegramToken, ['hash']))
  return server.inject({ method: 'POST', url: '/api/auth/telegram', payload: { initData: fields.toString() } })
}

async function invitation(server: ReturnType<typeof createApp>, target: string, token: string) {
  return server.inject({ method: 'POST', url: '/api/staff/' + target + '/invite', headers: { authorization: 'Bearer ' + token } })
}

it('verified login returns client, staff and owner roles and binds a session to the Telegram ID', async () => {
  await withTelegram(async server => {
    const client = await telegramLogin(server, IDS.client, 'staff_' + mira)
    expect(client.statusCode).toBe(200)
    expect(client.json()).toMatchObject({ role: 'client', staffId: null, launch: { kind: 'staff', id: mira },
      user: { id: IDS.client, language: 'en-US', preferredLanguage: 'en' } })
    expect((await telegramLogin(server, IDS.staff, 'service_' + manicure)).json())
      .toMatchObject({ role: 'staff', staffId: mira, launch: { kind: 'service', id: manicure } })
    expect((await telegramLogin(server, IDS.owner)).json()).toMatchObject({ role: 'owner', staffId: null })
    expect((await server.inject({ url: '/api/me', headers: { authorization: 'Bearer ' + client.json().token } })).json())
      .toEqual({ role: 'client', staffId: null })
    expect(await db.selectFrom('client').select(['name', 'username', 'language', 'phone', 'consent_at'])
      .where('telegram_id', '=', String(IDS.client)).executeTakeFirstOrThrow())
      .toEqual({ name: 'Anna Demo', username: 'tester', language: 'en', phone: '', consent_at: null })
  })
})

it('invites are owner-only, redeemable once and audited even when rejected', async () => {
  await db.updateTable('staff').set({ telegram_id: null }).where('id', '=', lina).execute()
  await withTelegram(async server => {
    const owner = (await telegramLogin(server, IDS.owner)).json().token
    const client = (await telegramLogin(server, IDS.client)).json().token
    const staff = (await telegramLogin(server, IDS.staff)).json().token
    expect((await invitation(server, lina, client)).statusCode).toBe(403)
    expect((await invitation(server, lina, staff)).statusCode).toBe(403)
    const issued = await invitation(server, lina, owner)
    expect(issued.statusCode).toBe(201)
    const { url, expiresAt } = issued.json()
    const param = new URL(url).searchParams.get('startapp')!
    expect(param).toMatch(/^invite_[A-Za-z0-9_-]{43}$/)
    expect(expiresAt).toBe('2026-12-01T06:00:00.000Z')
    const stored = await db.selectFrom('staff').select('invite_token').where('id', '=', lina).executeTakeFirstOrThrow()
    expect(stored.invite_token).toMatch(/^[a-f0-9]{64}$/)
    const linked = await telegramLogin(server, IDS.staff, param)
    expect(linked.statusCode).toBe(409)
    expect(linked.json()).toEqual({ error: { code: 'telegram_already_linked' } })
    const success = await telegramLogin(server, IDS.client, param)
    expect(success.statusCode).toBe(200)
    expect(success.json()).toMatchObject({ role: 'staff', staffId: lina, startParam: null })
    expect((await server.inject({ url: '/api/me', headers: { authorization: 'Bearer ' + client } })).json())
      .toEqual({ role: 'staff', staffId: lina })
    const replay = await telegramLogin(server, IDS.client2, param)
    expect(replay.statusCode).toBe(409)
    expect(replay.json()).toEqual({ error: { code: 'invite_used' } })
    const audit = await db.selectFrom('audit_log').select(['action', 'details']).where('entity_id', '=', lina).execute()
    expect(audit.map(row => row.action).sort()).toEqual([
      'staff.invite.invite_used', 'staff.invite.issued', 'staff.invite.redeemed', 'staff.invite.telegram_already_linked'
    ])
    expect(audit.every(row => JSON.stringify(row.details) === '{}')).toBe(true)
  })
})

it('rotates pending invites and rejects an invite at its expiry boundary', async () => {
  await db.updateTable('staff').set({ telegram_id: null }).where('id', '=', lina).execute()
  await withTelegram(async server => {
    const owner = (await telegramLogin(server, IDS.owner)).json().token
    const older = (await invitation(server, lina, owner)).json()
    const newer = (await invitation(server, lina, owner)).json()
    const param = (url: string) => new URL(url).searchParams.get('startapp')!
    expect((await telegramLogin(server, IDS.client, param(older.url))).statusCode).toBe(404)
    now = new Date(newer.expiresAt)
    const expired = await telegramLogin(server, IDS.client, param(newer.url))
    expect(expired.statusCode).toBe(410)
    expect(expired.json()).toEqual({ error: { code: 'invite_expired' } })
    expect(await db.selectFrom('staff').select('telegram_id').where('id', '=', lina).executeTakeFirstOrThrow())
      .toEqual({ telegram_id: null })
  })
})

it('keeps a chosen bot language and attributes the next booking to the remembered /start source', async () => {
  const store = botData(db, clock)
  await store.profile({ id: IDS.client, firstName: 'Anna', languageCode: 'en' })
  await store.setLanguage(IDS.client, 'uk')
  await store.rememberSource(IDS.client, 'src_instagram')
  await withTelegram(async server => {
    const login = await telegramLogin(server, IDS.client)
    expect(login.json()).toMatchObject({ startParam: 'src_instagram', user: { preferredLanguage: 'uk' } })
    const booked = await book('client', FAR, { language: 'en' })
    expect(await db.selectFrom('appointment').select(['channel', 'start_param_source']).where('id', '=', booked.id)
      .executeTakeFirstOrThrow()).toEqual({ channel: 'instagram', start_param_source: 'src_instagram' })
    const next = await telegramLogin(server, IDS.client)
    expect(next.json()).toMatchObject({ startParam: null, user: { preferredLanguage: 'uk' } })
  })
})

it('moves a manual client’s appointment when their own Telegram contact is verified', async () => {
  const phone = '+380501234567'
  const manual = await call('staff', 'POST', '/appointments/manual', {
    staffId: mira, startAt: FAR, name: 'Phone client', phone, channel: 'phone', serviceIds: [manicure]
  })
  expect(manual.statusCode).toBe(201)
  const store = botData(db, clock)
  await store.profile({ id: IDS.client, firstName: 'Anna' })
  await store.verifyPhone(IDS.client, phone)
  await store.setBlocked(IDS.client, true)
  const row = await db.selectFrom('client as c').innerJoin('appointment as a', 'a.client_id', 'c.id')
    .select(['c.telegram_id', 'c.phone', 'c.phone_verified', 'c.bot_blocked']).where('a.id', '=', manual.json().id)
    .executeTakeFirstOrThrow()
  expect(row).toEqual({ telegram_id: String(IDS.client), phone, phone_verified: true, bot_blocked: true })
})

it('scopes client search, visit totals, history and note updates to the master', async () => {
  const first = await book('client')
  const other = await book('client', FAR2, { staffId: lina })
  await book('client2', FAR, { staffId: lina, phone: '+12025550101' })
  await db.updateTable('appointment').set({ status: 'completed' }).where('id', '=', first.id).execute()
  await db.updateTable('appointment').set({ status: 'no_show' }).where('id', '=', other.id).execute()
  await db.updateTable('client').set({ username: 'test_visit' }).where('telegram_id', '=', String(IDS.client)).execute()
  const { clients } = (await call('staff', 'GET', '/clients?q=%40test_visit')).json()
  expect(clients).toEqual([expect.objectContaining({ completedCount: 1, noShowCount: 0, lastVisitAt: FAR })])
  const id = clients[0].id
  expect((await call('staff', 'GET', '/clients?q=555-0100')).json().clients).toHaveLength(1)
  expect((await call('staff', 'GET', '/clients?q=%25')).json().clients).toHaveLength(0)
  const page = (await call('owner', 'GET', '/clients?limit=1')).json()
  const second = (await call('owner', 'GET', '/clients?limit=1&cursor=' + page.nextCursor)).json()
  expect(page.clients[0].id).not.toBe(second.clients[0].id)
  expect(second.nextCursor).toBeNull()
  const foreign = (await call('owner', 'GET', '/clients?q=5550101')).json().clients[0].id
  expect((await call('staff', 'GET', '/clients/' + foreign)).statusCode).toBe(404)
  expect((await call('staff', 'PATCH', '/clients/' + foreign, { notes: 'test' })).statusCode).toBe(404)
  expect((await call('staff', 'PATCH', '/clients/' + id, { notes: 'call +12025550100' })).statusCode).toBe(200)
  expect((await call('staff', 'GET', '/clients/' + id)).json().appointments.map((a: { id: string }) => a.id)).toEqual([first.id])
  const owner = (await call('owner', 'GET', '/clients/' + id)).json()
  expect(owner.client).toMatchObject({ completedCount: 1, noShowCount: 1, notes: 'call +12025550100' })
  expect(owner.appointments).toHaveLength(2)
  expect((await db.selectFrom('audit_log').select('details').where('entity_id', '=', id).executeTakeFirst())?.details)
    .toEqual({ fields: ['notes'] })
})

it('manages the owner catalog and staff overrides without rewriting booking snapshots', async () => {
  const booked = await book('client')
  const url = '/admin/services/' + manicure
  const created = await call('owner', 'POST', '/admin/services', {
    name: { uk: 'Тест' }, duration_min: 30, price_amount: 15000, deposit_type: 'percent', deposit_value: 10
  })
  expect(created.statusCode).toBe(201)
  const id = created.json().service.id
  expect((await call('owner', 'POST', '/admin/services', {
    name: { en: 'Missing default' }, duration_min: 30, price_amount: 1000
  })).statusCode).toBe(400)
  expect((await call('owner', 'PATCH', url, { description: { de: 'Test' } })).statusCode).toBe(400)
  expect((await call('owner', 'PATCH', url, { deposit_type: 'fixed', deposit_value: 70000 })).statusCode).toBe(400)
  expect((await call('owner', 'PATCH', url, { price_amount: 70000, is_active: false })).statusCode).toBe(200)
  const staff = [{ staffId: mira, priceOverride: 12000, durationOverride: 25 }]
  expect((await call('owner', 'PUT', `/admin/services/${id}/staff`, staff)).json()).toEqual({ staff })
  const invalid = [{ staffId: randomUUID() }]
  expect((await call('owner', 'PUT', `/admin/services/${id}/staff`, invalid)).statusCode).toBe(404)
  const { services } = (await call('owner', 'GET', '/admin/services')).json()
  expect(services).toContainEqual(expect.objectContaining({ id, staff }))
  expect(services).toContainEqual(expect.objectContaining({ id: manicure, is_active: false, price_amount: 70000 }))
  expect((await call('client', 'GET', '/services')).json().services).not.toContainEqual(expect.objectContaining({ id: manicure }))
  expect((await call('client', 'GET', '/appointments/mine')).json().appointments).toContainEqual(expect.objectContaining({
    id: booked.id, priceTotal: 65000, segments: [expect.objectContaining({ price: 65000 })]
  }))
})

it('lets masters edit their own profile and hours while preserving scheduled visits', async () => {
  const booked = await book('client')
  const hoursUrl = '/staff/' + mira + '/working-hours'
  expect((await call('staff', 'GET', '/admin/staff')).json().staff).toEqual([
    expect.objectContaining({ id: mira, telegramLinked: true, inviteActive: false })
  ])
  await db.updateTable('staff').set({ telegram_id: null, invite_token: 'not-for-display', expires_at: new Date(+now + 5000) })
    .where('id', '=', lina).execute()
  const staff = (await call('owner', 'GET', '/admin/staff')).json().staff
  expect(staff[1]).toMatchObject({ id: lina, telegramLinked: false, inviteActive: true })
  expect(JSON.stringify(staff)).not.toContain('not-for-display')
  expect((await call('staff', 'PATCH', '/admin/staff/' + mira, { bio: { uk: 'Опис' } })).statusCode).toBe(200)
  expect((await call('staff', 'PATCH', '/admin/staff/' + mira, { is_active: false })).statusCode).toBe(403)
  expect((await call('staff', 'PATCH', '/admin/staff/' + lina, { priority: 1 })).statusCode).toBe(404)
  expect((await call('staff', 'PUT', '/staff/' + lina + '/working-hours', [])).statusCode).toBe(404)
  expect((await call('owner', 'GET', hoursUrl)).json().workingHours).toHaveLength(12)

  const hours = [{ weekday: 3, start: '14:00', end: '15:00' }, { weekday: 3, start: '15:00', end: '16:00' }]
  expect((await call('staff', 'PUT', hoursUrl, hours)).statusCode).toBe(200)
  expect((await call('staff', 'GET', hoursUrl)).json().workingHours).toEqual(hours)
  const slots = '/slots?from=2026-12-02&to=2026-12-02&staffId=' + mira + '&serviceIds=' + manicure
  expect((await call('client', 'GET', slots)).json().slots[0].startAt).toBe('2026-12-02T12:00:00.000Z')
  expect((await call('owner', 'PATCH', '/admin/staff/' + mira, { is_active: false })).statusCode).toBe(200)
  expect((await call('client', 'GET', slots)).json().slots).toEqual([])
  expect((await call('owner', 'GET', '/admin/staff')).json().staff[0].is_active).toBe(false)
  expect((await call('client', 'GET', '/appointments/mine')).json().appointments).toContainEqual(expect.objectContaining({
    id: booked.id, startAt: FAR, endAt: '2026-12-02T08:45:00.000Z', status: 'confirmed'
  }))
})

it('lists only overlapping blocks and checks access before looking up the master', async () => {
  const block = { staffId: mira, startAt: FAR, endAt: FAR2, reason: 'Pause' }
  expect((await call('staff', 'POST', '/time-off', block)).statusCode).toBe(201)
  const range = 'from=2026-12-02&to=2026-12-02&staffId='
  expect((await call('staff', 'GET', '/time-off?' + range + mira)).json().timeOff).toEqual([expect.objectContaining(block)])
  expect((await call('staff', 'GET', '/time-off?' + range + lina)).statusCode).toBe(404)
  expect((await call('owner', 'GET', '/time-off?' + range + lina)).json().timeOff).toEqual([])
})

it('updates business and rules together, audits only changed field names and refreshes the catalog', async () => {
  const body = {
    business: {
      name: 'Updated', description: 'New profile', address: 'Test address', map_url: 'https://example.test/map',
      contacts: 'Public contact', timezone: 'Europe/Berlin', currency: 'EUR', enabled_languages: ['en'], default_language: 'en',
      policy_url: 'https://example.test/policy'
    },
    settings: {
      slot_step_min: 30, min_notice_hours: 0, max_advance_days: 45, cancel_window_hours: 24, auto_confirm: false,
      hold_minutes: 60, reminder_offsets_min: [60, 10], pending_timeout_hours: 6, status_correction_hours: 24,
      deposit_requisites: 'private-bank-details', deposit_link: 'https://example.test/private', digest_time: '09:30'
    }
  }
  const response = await call('owner', 'PATCH', '/admin/settings', body)
  expect(response.statusCode).toBe(200)
  expect(response.json()).toMatchObject(body)
  expect((await call('owner', 'GET', '/admin/settings')).json()).toMatchObject(body)
  const catalog = (await call('client', 'GET', '/services')).json()
  expect(catalog).toMatchObject({ maxAdvanceDays: 45, business: {
    name: 'Updated', currency: 'EUR', defaultLanguage: 'en', languages: ['en'], timezone: 'Europe/Berlin',
    address: 'Test address', mapUrl: 'https://example.test/map', policyUrl: 'https://example.test/policy'
  } })
  expect(JSON.stringify(catalog)).not.toContain('private')
  expect((await call('owner', 'PATCH', '/admin/settings', {
    business: { enabled_languages: ['uk'] }, settings: { max_advance_days: 1 }
  })).statusCode).toBe(400)
  expect((await call('owner', 'PATCH', '/admin/settings', body)).statusCode).toBe(200)
  const audit = await db.selectFrom('audit_log').select('details').where('action', '=', 'business.settings_updated').execute()
  expect(audit).toEqual([{ details: { fields: expect.arrayContaining(['business.currency', 'settings.deposit_requisites']) } }])
  expect(JSON.stringify(audit)).not.toContain('private')
  expect((await call('owner', 'GET', '/admin/settings')).json().settings.max_advance_days).toBe(45)
})

it('moves future slots to the new staff timezone and preserves existing booking instants', async () => {
  const booked = await book('client')
  const query = '/slots?from=2026-12-03&to=2026-12-03&staffId=' + mira + '&serviceIds=' + manicure
  expect((await call('client', 'GET', query)).json().slots[0].startAt).toBe('2026-12-03T07:00:00.000Z')
  expect((await call('staff', 'PATCH', '/admin/staff/' + mira, { timezone: 'Europe/Berlin' })).statusCode).toBe(200)
  expect((await call('client', 'GET', query)).json().slots[0].startAt).toBe('2026-12-03T08:00:00.000Z')
  expect((await call('client', 'GET', '/appointments/mine')).json().appointments).toContainEqual(expect.objectContaining({
    id: booked.id, startAt: FAR, endAt: '2026-12-02T08:45:00.000Z'
  }))
})

it('discloses deposit instructions only to the booking holder while payment is pending or claimed', async () => {
  const settings = { deposit_requisites: 'private instructions', deposit_link: 'https://example.test/private' }
  await db.updateTable('settings').set(settings).execute()
  await db.updateTable('service').set({ deposit_type: 'fixed', deposit_value: 10000 }).where('id', '=', manicure).execute()
  const booked = await book('client')
  const expected = { id: booked.id, depositRequisites: settings.deposit_requisites, depositLink: settings.deposit_link }
  const mine = async () => (await call('client', 'GET', '/appointments/mine')).json().appointments[0]
  expect(await mine()).toMatchObject({ ...expected, paymentStatus: 'pending' })
  expect((await call('client2', 'GET', '/appointments/mine')).json().appointments).toEqual([])
  expect((await call('staff', 'GET', '/appointments/mine')).json().appointments).toEqual([])
  const schedule = (await call('owner', 'GET', '/schedule?from=2026-12-02&to=2026-12-02')).json().appointments[0]
  const clientId = schedule.client.id
  const history = (await call('staff', 'GET', '/clients/' + clientId)).json().appointments[0]
  for (const view of [schedule, history]) {
    expect(view.id).toBe(booked.id)
    expect(view).not.toHaveProperty('depositRequisites')
    expect(view).not.toHaveProperty('depositLink')
  }
  await call('client', 'POST', `/appointments/${booked.id}/claim-payment`)
  expect(await mine()).toMatchObject({ ...expected, paymentStatus: 'claimed' })
  await call('staff', 'POST', `/appointments/${booked.id}/transition`, { action: 'confirm' })
  expect(await mine()).toMatchObject({ status: 'confirmed' })
  expect(await mine()).not.toHaveProperty('depositRequisites')
  expect(await mine()).not.toHaveProperty('depositLink')
})

it('reports business-local statistics and reconciles completed revenue with a generated ledger', async () => {
  const first = await book('client')
  const second = await book('client', FAR2)
  const missed = await book('client2', FAR, { staffId: lina, phone: '+12025550101' })
  const manual = await call('owner', 'POST', '/appointments/manual', {
    staffId: lina, startAt: FAR2, name: 'Walk-in', phone: '+12025550102', channel: 'walk_in',
    segments: [{ serviceId: null, name: 'Custom', durationMin: 30, price: 25000, bufferMin: 5 }]
  })
  expect(manual.statusCode).toBe(201)
  const manualId = manual.json().id
  // In Kyiv, 22:15 UTC is on December 3; exclude it from the December 2 report.
  const nextDay = await book('client2', '2026-12-03T08:00:00.000Z', { staffId: lina })
  await pool.query(`UPDATE appointment SET start_at = start_at - interval '9 hours 45 minutes',
    end_at = end_at - interval '9 hours 45 minutes', occupied_end = occupied_end - interval '9 hours 45 minutes' WHERE id = $1`, [nextDay.id])
  await call('staff', 'POST', '/time-off', { staffId: mira, startAt: '2026-12-02T14:00:00Z', endAt: '2026-12-02T15:00:00Z' })
  now = new Date('2026-12-03T00:00:00Z')
  for (const id of [first.id, second.id, manualId, nextDay.id])
    expect((await call('owner', 'POST', `/appointments/${id}/transition`, { action: 'complete' })).statusCode).toBe(200)
  expect((await call('owner', 'POST', `/appointments/${missed.id}/transition`, { action: 'no_show' })).statusCode).toBe(200)

  const url = '/stats?from=2026-12-02&to=2026-12-02'
  const response = await call('owner', 'GET', url)
  expect(response.statusCode).toBe(200)
  const report = response.json()
  expect(report).toMatchObject({
    statusCounts: { completed: 3, no_show: 1, confirmed: 0 }, currency: 'UAH', revenue: 155000,
    revenueByCurrency: { UAH: 155000 }, noShowRate: 0.25, repeatClients: 1,
    utilization: [
      { staffId: mira, workingMinutes: 420, occupiedMinutes: 110, rate: 110 / 420 },
      { staffId: lina, workingMinutes: 480, occupiedMinutes: 90, rate: 90 / 480 }
    ],
    topServices: [{ serviceId: manicure, count: 2, revenue: 130000 }, { serviceId: null, count: 1, revenue: 25000 }]
  })
  const mine = (await call('staff', 'GET', url)).json()
  expect(mine).toMatchObject({ statusCounts: { completed: 2, no_show: 0 }, revenue: 130000, repeatClients: 1 })
  expect(mine.utilization.map((row: { staffId: string }) => row.staffId)).toEqual([mira])
  expect((await call('staff', 'GET', url + '&staffId=' + lina)).statusCode).toBe(404)
  expect((await call('owner', 'GET', url + '&staffId=' + lina)).json()).toMatchObject({ revenue: 25000, repeatClients: 0 })
  expect((await call('owner', 'GET', '/stats?from=2026-12-03&to=2026-12-03')).json()).toMatchObject({ revenue: 65000 })

  const dir = await mkdtemp(join(tmpdir(), 'booking-admin-stats-'))
  try {
    const path = join(dir, 'data', 'ledger.xlsx')
    const sink = new LocalFileSink(path)
    while (await syncNext(db, sink)) { /* drain */ }
    const workbook = new ExcelJS.Workbook()
    await workbook.xlsx.readFile(path)
    let ledgerTotal = 0
    const start = Date.parse('2026-12-01T22:00:00Z'), end = Date.parse('2026-12-02T22:00:00Z')
    workbook.getWorksheet('Записи')!.eachRow((row, index) => {
      if (index === 1 || row.getCell(14).value !== 'completed' || row.getCell(11).value !== report.currency) return
      const startAt = Date.parse(String(row.getCell(6).value))
      if (startAt >= start && startAt < end) ledgerTotal += Math.round(Number(row.getCell(10).value) * 100)
    })
    expect(ledgerTotal).toBe(report.revenue)
  } finally { await rm(dir, { recursive: true, force: true }) }

  await db.updateTable('business').set({ currency: 'EUR' }).execute()
  expect((await call('owner', 'GET', url)).json()).toMatchObject({ currency: 'EUR', revenue: 0, revenueByCurrency: { UAH: 155000 } })
})

it('returns 403 to clients for all team endpoints and to masters for owner-only endpoints', async () => {
  const cases = [
    ['GET', '/clients'],
    ['GET', '/clients/' + mira],
    ['PATCH', '/clients/' + mira, { notes: 'test' }],
    ['GET', '/admin/services'],
    ['POST', '/admin/services', { name: { uk: 'Тест' }, duration_min: 10, price_amount: 100 }],
    ['PATCH', '/admin/services/' + manicure, { is_active: false }],
    ['PUT', '/admin/services/' + manicure + '/staff', [{ staffId: mira }]],
    ['GET', '/admin/staff'],
    ['PATCH', '/admin/staff/' + mira, { name: { uk: 'Тест' } }],
    ['GET', '/staff/' + mira + '/working-hours'],
    ['PUT', '/staff/' + mira + '/working-hours', []],
    ['GET', '/time-off?from=2026-12-02&to=2026-12-02&staffId=' + mira],
    ['GET', '/admin/settings'],
    ['PATCH', '/admin/settings', { settings: { auto_confirm: false } }],
    ['GET', '/stats?from=2026-12-02&to=2026-12-02']
  ] as const
  for (const [method, url, payload] of cases) {
    expect((await call('client', method, url, payload)).statusCode, method + ' ' + url).toBe(403)
    if (url.startsWith('/admin/services') || url.startsWith('/admin/settings'))
      expect((await call('staff', method, url, payload)).statusCode, method + ' ' + url).toBe(403)
  }
})

// ---------------------------------------------------------------- reminders, notifications and digests with a fake Bot API
function fakeDelivery() {
  const bot = telegramBot(botData(db, clock), '123456:test-token', {})
  const send = vi.fn(async (_payload: unknown) => ({ ok: true, result: {} }))
  bot.api.config.use(async (_prev, method, payload) => {
    if (method !== 'sendMessage') throw new Error('Unexpected Bot API method: ' + method)
    return await send(payload) as never
  })
  const payload = (index: number) => send.mock.calls[index]?.[0] as { chat_id: string; text: string
    reply_markup?: { inline_keyboard: { text: string; callback_data?: string; web_app?: { url: string } }[][] } }
  return { send, deliver: telegramDelivery(bot), payload }
}

it('sends both configured reminder offsets on time and reserves a single attempt across workers', async () => {
  const a = await book('client', FAR, { language: 'en', timezone: 'Europe/Berlin' })
  const { send, deliver, payload } = fakeDelivery()
  const poll = () => sendNextReminder(db, deliver, clock, 'https://booking.example/')
  now = new Date('2026-12-01T07:59:59Z')
  expect(await poll()).toBe(false)
  now = new Date(+now + 1000)
  expect((await Promise.all([poll(), poll()])).sort()).toEqual([false, true])
  expect(await poll()).toBe(false)
  expect(send).toHaveBeenCalledTimes(1)
  expect(payload(0).text).toContain(botText('en').reminder)
  expect(payload(0).text).toContain('Europe/Kyiv')
  expect(payload(0).text).toContain('Europe/Berlin')
  expect(payload(0).reply_markup?.inline_keyboard[0]?.[1]?.web_app?.url).toBe('https://booking.example/?view=mine')
  now = new Date('2026-12-02T06:00:00Z')
  expect(await poll()).toBe(true)
  expect(await poll()).toBe(false)
  expect(send).toHaveBeenCalledTimes(2)
  const reminders = await db.selectFrom('reminder').select(['status', 'attempts', 'last_error'])
    .where('appointment_id', '=', a.id).execute()
  expect(reminders).toEqual(Array(2).fill({ status: 'sent', attempts: 1, last_error: null }))
})

it('skips cancelled and past visits and stops after Telegram reports bot_blocked', async () => {
  const a = await book('client')
  const b = await book('client2', FAR2)
  await call('client2', 'POST', `/appointments/${b.id}/cancel`)
  // Simulate an old queued reminder left behind by an earlier deployment.
  await db.insertInto('reminder').values({ appointment_id: b.id, send_at: now }).execute()
  const fake = fakeDelivery()
  fake.send.mockResolvedValueOnce({ ok: false, error_code: 403, description: 'Forbidden: bot was blocked by the user' } as never)
  const poll = () => sendNextReminder(db, fake.deliver, clock)
  expect(await poll()).toBe(true)
  now = new Date('2026-12-02T06:00:00Z')
  expect(await poll()).toBe(true)
  expect(await poll()).toBe(true)
  expect(await poll()).toBe(false)
  expect(fake.send).toHaveBeenCalledOnce()
  expect(await db.selectFrom('client').select('bot_blocked').where('telegram_id', '=', String(IDS.client)).executeTakeFirst())
    .toEqual({ bot_blocked: true })
  const rows = await db.selectFrom('reminder').select(['status', 'attempts', 'last_error'])
    .where('appointment_id', '=', a.id).orderBy('send_at').execute()
  expect(rows).toEqual([{ status: 'failed', attempts: 1, last_error: 'bot_blocked' },
    { status: 'skipped', attempts: 0, last_error: 'bot_blocked' }])
  const past = await book('client2', '2026-12-03T08:00:00.000Z')
  now = new Date('2026-12-03T08:00:00Z')
  while (await poll()) { /* drain due reminders */ }
  expect(fake.send).toHaveBeenCalledOnce()
  expect(await db.selectFrom('reminder').select('status').where('appointment_id', '=', past.id).execute())
    .toEqual(Array(2).fill({ status: 'skipped' }))
})

it('retries explicit transient errors with backoff and never retries an uncertain send', async () => {
  const a = await book('client')
  const fake = fakeDelivery()
  const fail = { ok: false, error_code: 500, description: 'Temporary error' }
  fake.send.mockResolvedValueOnce(fail as never).mockResolvedValueOnce(fail as never).mockResolvedValueOnce(fail as never)
  const poll = () => sendNextReminder(db, fake.deliver, clock)
  now = new Date('2026-12-01T08:00:00Z')
  expect(await poll()).toBe(true)
  expect(await poll()).toBe(false)
  now = new Date(+now + 60000)
  expect(await poll()).toBe(true)
  now = new Date(+now + 60000)
  expect(await poll()).toBe(false)
  now = new Date(+now + 60000)
  expect(await poll()).toBe(true)
  expect(await poll()).toBe(false)
  expect(await db.selectFrom('reminder').select(['status', 'attempts']).where('appointment_id', '=', a.id)
    .orderBy('send_at').executeTakeFirst()).toEqual({ status: 'failed', attempts: 3 })
  now = new Date('2026-12-02T06:00:00Z')
  await expect(sendNextReminder(db, async () => { throw new Error('simulated crash') }, clock)).rejects.toThrow('simulated crash')
  expect(await poll()).toBe(false)
})

const clicker = (id: number) => ({ id, firstName: 'Demo', languageCode: 'uk' })

it('only lets the client confirm once and invalidates the old button on reschedule', async () => {
  const a = await book('client')
  const fake = fakeDelivery()
  now = new Date('2026-12-01T08:00:00Z')
  await sendNextReminder(db, fake.deliver, clock)
  const button = fake.payload(0).reply_markup!.inline_keyboard[0]![0]!.callback_data!
  const callback = bookingCallback(db, clock)
  const text = botText('uk').callback
  expect((await callback(clicker(IDS.client2), button)).answer).toBe(text.unavailable)
  expect(await callback(clicker(IDS.client), button)).toMatchObject({ answer: text.visitConfirmed, remove: 'pressed' })
  const confirmed = now.toISOString()
  now = new Date(+now + 1000)
  expect((await callback(clicker(IDS.client), button)).answer).toBe(text.already)
  const team = await call('staff', 'GET', '/schedule?from=2026-12-02&to=2026-12-02')
  expect(team.json().appointments).toContainEqual(expect.objectContaining({ id: a.id, clientConfirmedAt: confirmed }))
  expect((await call('client', 'POST', `/appointments/${a.id}/reschedule`, { startAt: FAR2 })).statusCode).toBe(200)
  expect((await callback(clicker(IDS.client), button)).answer).toBe(text.unavailable)
  const row = await db.selectFrom('appointment').select('client_confirmed_at').where('id', '=', a.id).executeTakeFirst()
  expect(row?.client_confirmed_at).toBeNull()
  const reminders = await db.selectFrom('reminder').select('send_at').where('appointment_id', '=', a.id)
    .where('status', '=', 'pending').orderBy('send_at').execute()
  expect(reminders.map(r => r.send_at.toISOString())).toEqual(['2026-12-01T10:00:00.000Z', '2026-12-02T08:00:00.000Z'])
})

it('delivers staff event messages, rejects a foreign staff callback and applies an owner callback once', async () => {
  await db.updateTable('settings').set({ auto_confirm: false }).execute()
  const a = await book('client')
  const fake = fakeDelivery()
  const poll = () => sendNextStaffNotification(db, fake.deliver, clock, 60)
  expect((await Promise.all([poll(), poll()])).sort()).toEqual([false, true])
  const message = fake.payload(0)
  expect(message.chat_id).toBe(String(IDS.staff))
  const button = message.reply_markup!.inline_keyboard[0]![0]!.callback_data!
  const callback = bookingCallback(db, clock, String(IDS.owner))
  expect((await callback(clicker(IDS.staff2), button)).answer).toBe(botText('uk').callback.unavailable)
  expect(await callback(clicker(IDS.owner), button)).toMatchObject({ remove: 'all', answer: botText('uk').staffNotification.approved })
  expect((await callback(clicker(IDS.owner), button)).answer).toBe(botText('uk').callback.unavailable)
  expect(await status(a.id)).toBe('confirmed')
  expect((await call('client', 'POST', `/appointments/${a.id}/reschedule`, { startAt: FAR2 })).statusCode).toBe(200)
  expect(await poll()).toBe(true)
  expect(fake.payload(1).text).toContain(botText('uk').staffNotification.rescheduled)
  expect((await call('client', 'POST', `/appointments/${a.id}/cancel`)).statusCode).toBe(200)
  expect(await poll()).toBe(true)
  expect(fake.payload(2).text).toContain(botText('uk').staffNotification.cancelled)
  expect((await call('owner', 'POST', '/appointments/manual', {
    staffId: mira, startAt: FAR, name: 'Demo', phone: '+12025550110', channel: 'phone', serviceIds: [manicure]
  })).statusCode).toBe(201)
  expect(await poll()).toBe(true)
  expect(fake.payload(3).text).toContain(botText('uk').staffNotification.manual)
})

it.each(['approve', 'decline'])('can %s a claimed deposit and stops repeat notices after a decision', async action => {
  await db.updateTable('service').set({ deposit_type: 'fixed', deposit_value: 10000 }).where('id', '=', manicure).execute()
  const a = await book('client')
  const fake = fakeDelivery()
  const poll = () => sendNextStaffNotification(db, fake.deliver, clock, 60)
  expect(await poll()).toBe(true)
  expect((await call('client', 'POST', `/appointments/${a.id}/claim-payment`)).statusCode).toBe(200)
  expect(await poll()).toBe(true)
  expect(fake.payload(1).text).toContain(botText('uk').staffNotification.payment_claimed)
  now = new Date(+now + 59 * 60000)
  expect(await poll()).toBe(false)
  now = new Date(+now + 60000)
  expect(await poll()).toBe(true)
  expect(fake.payload(2).text).toContain(botText('uk').staffNotification.payment_reminder)
  const button = fake.payload(2).reply_markup!.inline_keyboard[0]!.find(b => b.callback_data?.startsWith(action + ':'))!.callback_data!
  const callback = bookingCallback(db, clock)
  expect((await callback(clicker(IDS.staff), button)).remove).toBe('all')
  expect(await status(a.id)).toBe(action === 'approve' ? 'confirmed' : 'cancelled_by_staff')
  now = new Date(+now + 60 * 60000)
  expect(await poll()).toBe(true)
  expect(fake.send).toHaveBeenCalledTimes(3)
  expect(await poll()).toBe(false)
})

it('sends the evening digest once for the correct local tomorrow across the spring transition', async () => {
  await db.updateTable('settings').set({ digest_time: '19:00' }).execute()
  await db.updateTable('staff').set({ timezone: 'Europe/Berlin' }).where('id', '=', mira).execute()
  await db.insertInto('working_hours').values({ staff_id: mira, weekday: 7, start_time: '09:00', end_time: '13:00' }).execute()
  now = new Date('2026-03-28T16:00:00Z')
  await book('client', '2026-03-29T08:00:00.000Z', { name: 'Demo visitor' })
  const fake = fakeDelivery()
  const poll = (skipEmpty = true) => sendDigests(db, fake.deliver, now, skipEmpty)
  now = new Date('2026-03-28T17:59:59Z')
  expect(await poll()).toBe(0)
  now = new Date(+now + 1000)
  expect((await Promise.all([poll(), poll()])).sort()).toEqual([0, 1])
  expect(fake.send).toHaveBeenCalledOnce()
  expect(fake.payload(0)).toMatchObject({ chat_id: String(IDS.staff), text: expect.stringContaining('10:00') })
  expect(fake.payload(0).text).toContain('Demo visitor')
  expect(fake.payload(0).text).toContain('Манікюр')
  now = new Date('2026-03-29T18:00:00Z')
  expect(await poll(false)).toBe(2)
  expect(fake.payload(1).text).toContain(botText('uk').empty)
})

it('Google 429 and an ambiguous 503 defer the outbox without blocking a booking or duplicating rows', async () => {
  const a = await book('client')
  const fake = fakeSheets({ Записи: [bookingColumns], Клиенты: [clientColumns] })
  fake.failWith((path, written) => !written && path === '/values:batchGet'
    ? new Response('secret response', { status: 429 }) : undefined)

  let entered!: () => void
  let resume!: () => void
  const inFlight = new Promise<void>(resolve => { entered = resolve })
  const canResume = new Promise<void>(resolve => { resume = resolve })
  const stalled = drainLedgerBatch(db, {
    destination: fake.sink.destination, upsert: entry => fake.sink.upsert(entry),
    upsertBatch: async (entries, hints) => {
      entered()
      await canResume
      return fake.sink.upsertBatch(entries, hints)
    }
  })
  await inFlight
  let b: Awaited<ReturnType<typeof book>>
  try {
    expect(await drainLedgerBatch(db, fake.sink)).toBe('busy')
    b = await book('client2', FAR2)
  } finally { resume() }
  expect(await stalled).toBe('failed')

  const failed = await db.selectFrom('sync_outbox').selectAll().where('entity_id', '=', a.id).executeTakeFirstOrThrow()
  expect(failed).toMatchObject({ status: 'pending', attempts: 1 })
  expect(failed.next_attempt_at.getTime()).toBeGreaterThan(Date.now())
  expect(await db.selectFrom('ledger_sync_state').select('last_error').executeTakeFirstOrThrow())
    .toEqual({ last_error: 'Google Sheets returned HTTP 429' })

  await db.updateTable('sync_outbox').set({ next_attempt_at: new Date(0) }).execute()
  fake.failWith((path, written) => written && path.includes('Записи') ? new Response('another secret', { status: 503 }) : undefined)
  expect(await drainLedgerBatch(db, fake.sink)).toBe('failed')
  expect(fake.sheets.get('Записи')).toHaveLength(3)

  await db.updateTable('sync_outbox').set({ next_attempt_at: new Date(0) }).execute()
  fake.failWith(undefined)
  expect(await drainLedgerBatch(db, fake.sink, true)).toBe('synced')
  expect(await drainLedgerBatch(db, fake.sink)).toBe('idle')
  const rows = fake.sheets.get('Записи')!.slice(1)
  expect(rows.map(row => row[0]).sort()).toEqual([a.id, b.id].sort())
  expect(rows.every(row => row[15] === '••••0100')).toBe(true)
  expect(await db.selectFrom('sheet_rows').selectAll().execute()).toHaveLength(4)
  expect(await db.selectFrom('sync_outbox').select('id').where('status', '=', 'pending').execute()).toHaveLength(0)
})

it('resync exports the full DB including clients without bookings and preserves owner columns on replay', async () => {
  const booking = await book('client')
  await upsertTelegramProfile(db, { id: IDS.client2, firstName: 'Profile only' })
  const dir = await mkdtemp(join(tmpdir(), 'ledger-resync-'))
  try {
    const sink = new LocalFileSink(join(dir, 'ledger.xlsx'))
    const read = async () => {
      const book = new ExcelJS.Workbook()
      await book.xlsx.readFile(sink.path)
      return book
    }
    expect(await resyncLedger(db, sink, true)).toEqual({ queued: 3, pending: 0 })
    const first = await read()
    first.getWorksheet('Записи')!.getCell('W2').value = 'owner note'
    first.getWorksheet('Клиенты')!.getCell('H2').value = 'client note'
    await first.xlsx.writeFile(sink.path)
    await call('staff', 'POST', `/appointments/${booking.id}/cancel`, { reason: 'x' })
    expect(await resyncLedger(db, sink, true)).toEqual({ queued: 3, pending: 0 })
    const result = await read()
    const bookings = result.getWorksheet('Записи')!
    expect(bookings.rowCount).toBe(2)
    expect(bookings.getCell('N2').value).toBe('cancelled_by_staff')
    expect(bookings.getCell('W2').value).toBe('owner note')
    const clients = result.getWorksheet('Клиенты')!
    expect(clients.rowCount).toBe(3)
    expect(clients.getCell('H2').value).toBe('client note')
    expect(clients.getColumn('B').values).toContain('Profile only')
    expect(await db.selectFrom('sync_outbox').select('id').where('op', '=', 'create').where('status', '=', 'pending').execute()).toHaveLength(1)
  } finally { await rm(dir, { recursive: true, force: true }) }
})

it('only owners can read ledger status, including retry counts, safe error and last success', async () => {
  expect((await app.inject({ url: '/api/admin/ledger-status' })).statusCode).toBe(401)
  expect((await call('client', 'GET', '/admin/ledger-status')).statusCode).toBe(403)
  expect((await call('staff', 'GET', '/admin/ledger-status')).statusCode).toBe(403)
  await book('client')
  const initial = await call('owner', 'GET', '/admin/ledger-status')
  expect(initial.headers['cache-control']).toBe('no-store')
  expect(initial.json()).toEqual({
    sink: 'local', localPath: resolve(root, 'data/ledger.xlsx'), spreadsheetUrl: null,
    pending: 1, errors: 0, lastSuccessAt: null, lastErrorAt: null, lastError: null
  })

  const dir = await mkdtemp(join(tmpdir(), 'ledger-status-'))
  const sink = new LocalFileSink(join(dir, 'ledger.xlsx'))
  const ownerApp = createApp(db, { clock, env: {
    LOG_LEVEL: 'silent', NODE_ENV: 'development', ALLOW_DEV_AUTH: '1',
    OWNER_TELEGRAM_IDS: String(IDS.owner), LEDGER_LOCAL_PATH: sink.path
  } })
  try {
    const response = await ownerApp.inject({ method: 'POST', url: '/api/auth/dev', payload: { telegramId: IDS.owner } })
    const getStatus = async () => (await ownerApp.inject({
      url: '/api/admin/ledger-status', headers: { authorization: 'Bearer ' + response.json().token }
    })).json()
    expect(await drainLedgerBatch(db, {
      destination: sink.destination, upsert: async () => { throw new Error('secret key and phone') }
    })).toBe('failed')
    const failed = await getStatus()
    expect(failed).toMatchObject({ pending: 1, errors: 1, lastSuccessAt: null, lastError: 'Ledger synchronization failed' })
    expect(Date.parse(failed.lastErrorAt)).toBeGreaterThan(0)
    await db.updateTable('sync_outbox').set({ next_attempt_at: new Date(0) }).execute()
    expect(await drainLedgerBatch(db, sink)).toBe('synced')
    const recovered = await getStatus()
    expect(recovered).toMatchObject({ pending: 0, errors: 0, lastError: failed.lastError, lastErrorAt: failed.lastErrorAt })
    expect(Date.parse(recovered.lastSuccessAt)).toBeGreaterThanOrEqual(Date.parse(failed.lastErrorAt))
  } finally {
    await ownerApp.close()
    await rm(dir, { recursive: true, force: true })
  }
})

it('exports only the signed-in client profile, consent, visits, segments and prepayment', async () => {
  await db.updateTable('service').set({ deposit_type: 'fixed', deposit_value: 10000 }).where('id', '=', manicure).execute()
  const own = await book('client', FAR, { name: 'Nova Demo', comment: 'test comment' })
  const other = await book('client2', FAR2, { name: 'Astra Demo', phone: '+12025550137' })
  expect((await app.inject({ url: '/api/me/export' })).statusCode).toBe(401)
  expect((await call('owner', 'GET', '/me/export?clientId=' + own.id)).statusCode).toBe(404)
  const response = await call('client', 'GET', '/me/export?clientId=' + other.id)
  expect(response.statusCode).toBe(200)
  expect(response.headers['cache-control']).toBe('no-store')
  const exported = response.json()
  expect(exported).toMatchObject({
    profile: { name: 'Nova Demo', telegram_id: String(IDS.client), phone: '+12025550100' },
    appointments: [{ id: own.id, client_comment: 'test comment',
      services: [{ service_id: manicure }], payment: { amount: 10000, status: 'pending' } }],
    consents: { booking: now.toISOString() }
  })
  expect(exported.appointments).toHaveLength(1)
})

it('anonymizes only own records, notifies staff, preserves aggregates and rewrites the ledger', async () => {
  const completed = await book('client', FAR, { comment: 'historical comment' })
  const missed = await book('client', FAR2)
  const unrelated = await book('client2', '2026-12-03T08:00:00.000Z', { phone: '+12025550139' })
  now = new Date('2026-12-02T11:00:00.000Z')
  expect((await call('staff', 'POST', `/appointments/${completed.id}/transition`, { action: 'complete' })).statusCode).toBe(200)
  expect((await call('staff', 'POST', `/appointments/${missed.id}/transition`, { action: 'no_show' })).statusCode).toBe(200)
  await db.updateTable('service').set({ deposit_type: 'fixed', deposit_value: 10000 }).where('id', '=', manicure).execute()
  const upcoming = await book('client', '2026-12-02T13:00:00.000Z', { comment: 'future comment' })
  expect((await call('client', 'POST', `/appointments/${upcoming.id}/claim-payment`)).statusCode).toBe(200)
  const { id: clientId } = await db.updateTable('client').set({
    username: 'nova_demo', notes: 'client note', phone_verified: true
  }).where('telegram_id', '=', String(IDS.client)).returning('id').executeTakeFirstOrThrow()

  const dir = await mkdtemp(join(tmpdir(), 'privacy-ledger-'))
  try {
    const sink = new LocalFileSink(join(dir, 'ledger.xlsx'))
    while (await drainLedgerBatch(db, sink) === 'synced') { /* drain */ }
    const read = async () => {
      const workbook = new ExcelJS.Workbook()
      await workbook.xlsx.readFile(sink.path)
      return workbook
    }
    const rowFor = (book: ExcelJS.Workbook, sheet: string, id: string) =>
      book.getWorksheet(sheet)!.getColumn(1).values.indexOf(id)
    const before = await read()
    const rowNumber = rowFor(before, 'Записи', completed.id)
    expect(before.getWorksheet('Записи')!.getRow(rowNumber).getCell(20).value).toBe('historical comment')

    expect((await app.inject({ method: 'POST', url: '/api/me/delete', payload: { confirm: true } })).statusCode).toBe(401)
    expect((await call('client', 'POST', '/me/delete', { confirm: false })).statusCode).toBe(400)
    expect((await call('client2', 'POST', '/me/delete', { confirm: true, clientId })).statusCode).toBe(400)
    const result = await call('client', 'POST', '/me/delete', { confirm: true })
    expect(result.statusCode).toBe(204)
    expect((await call('client', 'POST', '/me/delete', { confirm: true })).statusCode).toBe(204)
    expect((await call('client', 'GET', '/me/export')).statusCode).toBe(404)
    expect((await call('client2', 'GET', '/me/export')).json().appointments).toMatchObject([{ id: unrelated.id, status: 'confirmed' }])
    expect((await call('staff', 'PATCH', '/clients/' + clientId, { notes: 'irrelevant' })).statusCode).toBe(404)
    expect(await db.selectFrom('client').selectAll().where('id', '=', clientId).executeTakeFirst()).toMatchObject({
      telegram_id: null, name: '—', phone: '', username: null, notes: null, consent_at: null, no_show_count: 1
    })
    expect((await call('owner', 'GET', '/stats?from=2026-12-02&to=2026-12-02')).json()).toMatchObject({
      revenue: 65000, noShowRate: 0.5, statusCounts: { completed: 1, no_show: 1, cancelled_by_client: 1 }
    })
    expect(await db.selectFrom('payment').select('status').where('appointment_id', '=', upcoming.id).executeTakeFirst())
      .toEqual({ status: 'failed' })
    expect(await db.selectFrom('staff_notification').select('kind').where('appointment_id', '=', upcoming.id)
      .where('status', '=', 'pending').execute()).toEqual([{ kind: 'cancelled' }])
    expect(await db.selectFrom('audit_log').select('entity_id').where('action', '=', 'client.anonymized').execute())
      .toEqual([{ entity_id: clientId }])
    expect(await drainLedgerBatch(db, sink)).toBe('synced')
    expect(await drainLedgerBatch(db, sink)).toBe('idle')
    const after = await read()
    expect(rowFor(after, 'Записи', completed.id)).toBe(rowNumber)
    const booking = after.getWorksheet('Записи')!.getRow(rowNumber)
    expect([15, 16, 17, 20].map(column => booking.getCell(column).value)).toEqual(['—', '', null, null])
    const client = after.getWorksheet('Клиенты')!.getRow(rowFor(after, 'Клиенты', clientId))
    expect([2, 3, 4, 5, 6].map(column => client.getCell(column).value)).toEqual(['—', '', null, 1, 1])
  } finally { await rm(dir, { recursive: true, force: true }) }
})
