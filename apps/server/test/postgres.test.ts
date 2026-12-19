import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest'
import pg from 'pg'
import { runner } from 'node-pg-migrate'
import { randomUUID } from 'node:crypto'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import ExcelJS from 'exceljs'
import type { BookingInput, Receipt, Slot } from '@app/shared'
import { loadEnvironment, root } from '../src/config'
import { database, type Database } from '../src/db'
import { LocalFileSink, syncNext } from '../src/ledger'
import { createApp } from '../src/app'

const schema = 'booking_test_' + randomUUID().replaceAll('-', '')
const master = '00000000-0000-4000-8000-000000000001'
const manicure = '00000000-0000-4000-8000-000000000011'
const polish = '00000000-0000-4000-8000-000000000012'
const brows = '00000000-0000-4000-8000-000000000013'
const clock = () => new Date('2026-11-30T06:00:00Z')
let admin: pg.Client, pool: pg.Pool, db: Database, app: ReturnType<typeof createApp>, seed: string
let createdSchema = false
const tokens: string[] = []
beforeAll(async () => {
  const connectionString = process.env.DATABASE_URL ?? loadEnvironment()
  admin = new pg.Client({ connectionString })
  await admin.connect()
  await admin.query('CREATE SCHEMA ' + schema)
  createdSchema = true
  await runner({
    dbClient: admin, dir: resolve(root, 'apps/server/migrations'), direction: 'up',
    schema: [schema, 'public'], migrationsSchema: schema, migrationsTable: 'pgmigrations', singleTransaction: true, log: () => { }
  })
  pool = new pg.Pool({ connectionString, options: '-c search_path=' + schema + ',public' })
  db = database(pool)
  seed = await readFile(new URL('../src/seed.sql', import.meta.url), 'utf8')
  app = createApp(db, { clock, env: { NODE_ENV: 'development', ALLOW_DEV_AUTH: '1', LOG_LEVEL: 'silent' } })
  for (const telegramId of [710000001, 710000002]) {
    const res = await app.inject({ method: 'POST', url: '/api/auth/dev', payload: { telegramId } })
    expect(res.statusCode).toBe(200)
    tokens.push(res.json().token)
  }
})
beforeEach(async () => {
  await pool.query('TRUNCATE ' + ['audit_log', 'sync_outbox', 'payment', 'reminder', 'staff_notification', 'staff_digest', 'time_off', 'appointment_service', 'appointment', 'client', 'working_hours',
    'staff_service', 'service', 'staff', 'settings', 'business'].map(t => schema + '.' + t).join(','))
  await pool.query(seed)
})
afterAll(async () => {
  await app?.close()
  await db?.destroy()
  try { if (createdSchema) await admin.query('DROP SCHEMA ' + schema + ' CASCADE') }
  finally { await admin?.end() }
})
const request = (serviceIds = [manicure], staffId = master): BookingInput => ({
  staffId, serviceIds, startAt: '2026-11-30T08:00:00.000Z',
  idempotency_key: randomUUID(), name: 'Demo', phone: '+12025550100', language: 'uk', timezone: 'Europe/Kyiv', consent: true
})
const post = (who: number, body: BookingInput) => app.inject({
  method: 'POST', url: '/api/appointments',
  headers: { authorization: 'Bearer ' + tokens[who] }, payload: body
})
it('applies the seed twice and exposes the catalog, eligible staff and ranked quotes', async () => {
  await pool.query(seed)
  const get = (path: string) => app.inject({ url: '/api/' + path, headers: { authorization: 'Bearer ' + tokens[0] } })
  const catalog = (await get('services')).json()
  expect(catalog.business.name).toBe('Demo Beauty Studio')
  expect(catalog.services).toHaveLength(3)
  expect((await get('staff?serviceIds=' + manicure)).json().staff).toHaveLength(2)
  expect((await get('staff?serviceIds=' + [brows, manicure].join(','))).json().staff).toHaveLength(1)
  const { slots } = (await get('slots?staffId=any&serviceIds=' + [manicure, polish].join(',') + '&from=2026-11-30&to=2026-11-30')).json()
  expect(slots[0]).toMatchObject({ staff: { id: master }, bufferMin: 15, priceTotal: 105000 })
  expect(slots[0].segments.map((s: { durationMin: number }) => s.durationMin)).toEqual([45, 30])
  expect(await db.selectFrom('working_hours').selectAll().execute()).toHaveLength(24)
})
it.each([['chosen', master, manicure], ['any', 'any', brows]])('competing %s requests yield one 201 and one 409 with current slots', async (_, staffId, service) => {
  const results = await Promise.all([post(0, request([service!], staffId)), post(1, request([service!], staffId))])
  expect(results.map(r => r.statusCode).sort()).toEqual([201, 409])
  const { error } = results.find(r => r.statusCode === 409)!.json()
  expect(error.code).toBe('slot_taken')
  expect(error.slots.length).toBeGreaterThan(0)
  expect(error.slots.some((s: Slot) => s.startAt === request().startAt)).toBe(false)
  expect(await db.selectFrom('appointment').select('id').execute()).toHaveLength(1)
  expect(await db.selectFrom('sync_outbox').select('id').execute()).toHaveLength(1)
})
it('assigns the other specialist when both can do the service', async () => {
  const input = request([manicure], 'any')
  const results = await Promise.all([post(0, input), post(1, input)])
  expect(results.map(r => r.statusCode)).toEqual([201, 201])
  expect(new Set(results.map(r => r.json().staff.id)).size).toBe(2)
})
it('returns exactly the original receipt for concurrent and later client-key retries', async () => {
  const input = request([polish, manicure])
  const results = await Promise.all([post(0, input), post(0, input)])
  expect(results.map(r => r.statusCode).sort()).toEqual([200, 201])
  expect(results[0]!.json()).toEqual(results[1]!.json())
  await db.updateTable('service').set({ price_amount: 1 }).execute()
  expect((await post(0, input)).json()).toEqual(results[0]!.json())
  expect(await db.selectFrom('audit_log').select('id').execute()).toHaveLength(1)
  expect(await db.selectFrom('appointment_service').select('position').execute()).toHaveLength(2)
})
it('prices overrides and deposits on the server; snapshots final buffer and initial status', async () => {
  await db.updateTable('settings').set({ auto_confirm: false }).execute()
  await db.updateTable('staff_service').set({ price_override: 20000, duration_override: 25 }).where('service_id', '=', manicure).execute()
  const noDeposit = await post(0, { ...request(), priceTotal: 1 } as BookingInput)
  expect(noDeposit.json()).toMatchObject({ priceTotal: 20000, status: 'pending', bufferMin: 10, segments: [{ durationMin: 25 }] })
  await db.updateTable('service').set({ deposit_type: 'percent', deposit_value: 25 }).where('id', '=', manicure).execute()
  const held = await post(1, { ...request(), startAt: '2026-11-30T10:00:00Z' })
  expect(held.json()).toMatchObject({ status: 'held', depositRequired: 5000, holdExpiresAt: '2026-11-30T06:15:00.000Z' })
})
it('database enforces overlaps including buffer, allows adjacent intervals and releases cancellation', async () => {
  const original = (await post(0, request())).json<Receipt>()
  const template = await db.selectFrom('appointment').selectAll().where('id', '=', original.id).executeTakeFirstOrThrow()
  const insert = (start: string) => db.insertInto('appointment').values({
    ...template, id: randomUUID(), idempotency_key: randomUUID(),
    start_at: start, end_at: new Date(Date.parse(start) + 60000), occupied_end: new Date(Date.parse(start) + 11 * 60000)
  }).execute()
  await expect(insert(original.startAt)).rejects.toMatchObject({ code: '23P01' })
  await expect(insert(original.endAt)).rejects.toMatchObject({ code: '23P01' })
  await insert(original.occupiedEnd)
  await db.updateTable('appointment').set({ status: 'cancelled_by_client' }).where('id', '=', original.id).execute()
  await insert(original.startAt)
})
it('retries a failed sink, then writes and replays the outbox to data/ledger.xlsx without duplication', async () => {
  const result = await post(0, request([manicure, polish]))
  expect(result.statusCode).toBe(201)
  const id = result.json().id
  const dir = await mkdtemp(join(tmpdir(), 'booking-pg-'))
  try {
    const path = join(dir, 'data', 'ledger.xlsx')
    const sink = new LocalFileSink(path)
    await syncNext(db, { upsert: async () => { throw new Error('offline') } })
    expect(await db.selectFrom('sync_outbox').selectAll().executeTakeFirst()).toMatchObject({ status: 'pending', attempts: 1 })
    await db.updateTable('sync_outbox').set({ next_attempt_at: new Date(0) }).execute()
    await syncNext(db, sink, true)
    await db.updateTable('sync_outbox').set({ status: 'pending' }).execute()
    await syncNext(db, sink, true)
    expect(await syncNext(db, sink)).toBe(false)
    const book = new ExcelJS.Workbook()
    await book.xlsx.readFile(path)
    const rows = book.getWorksheet('Записи')!
    expect(rows.rowCount).toBe(2)
    expect(rows.getCell('A2').value).toBe(id)
    expect(rows.getCell('J2').value).toBe(1050)
    expect(rows.getCell('P2').value).toBe('••••0100')
    expect(book.getWorksheet('Клиенты')!.rowCount).toBe(2)
  } finally { await rm(dir, { recursive: true, force: true }) }
})
