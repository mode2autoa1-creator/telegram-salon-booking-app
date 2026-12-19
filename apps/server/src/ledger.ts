import ExcelJS from 'exceljs'
import { mkdir, readFile, rename, rm } from 'node:fs/promises'
import { dirname } from 'node:path'
import { randomUUID } from 'node:crypto'
import { DateTime } from 'luxon'
import { sql, type Selectable } from 'kysely'
import { labels } from './availability'
import type { Database } from './db'
import type { Client } from './database'
import { writeSummary } from './ledger-summary'
import { LedgerSyncError, safeLedgerError } from './ledger-errors'

export const bookingColumns = ['ID', 'Создано (UTC)', 'Дата', 'Время', 'Часовой пояс', 'Начало UTC', 'Мастер', 'Услуги', 'Минуты', 'Цена',
  'Валюта', 'Статус предоплаты', 'Предоплата', 'Статус', 'Клиент', 'Телефон', 'Telegram', 'Источник', 'Канал', 'Комментарий', 'Обновлено (UTC)']
export const clientColumns = ['ID', 'Имя', 'Телефон', 'Telegram', 'Визиты', 'Неявки', 'Последний визит (UTC)']
export type Cells = (string | number | Date | null)[]
export interface LedgerEntry { appointment: Cells | null; client: Cells }
export type LedgerSheet = 'Записи' | 'Клиенты'
export interface SheetRow { sheet: LedgerSheet; id: string; row: number }
export const sheetRowKey = (sheet: LedgerSheet, id: string) => sheet + ':' + id
export interface LedgerSink {
  readonly destination?: string
  upsert(entry: LedgerEntry): Promise<void>
  upsertBatch?(entries: LedgerEntry[], hints?: ReadonlyMap<string, number>): Promise<SheetRow[] | void>
}

function initSheet(sheet: ExcelJS.Worksheet, headers: string[]) {
  if (!sheet.rowCount) {
    sheet.addRow(headers).font = { bold: true }
    sheet.views = [{ state: 'frozen', ySplit: 1 }]
    headers.forEach((_, i) => { sheet.getColumn(i + 1).width = i === 0 ? 40 : 22 })
  }
}

function upsert(sheet: ExcelJS.Worksheet, values: Cells) {
  let row: ExcelJS.Row | undefined
  sheet.getColumn(1).eachCell((cell, index) => { if (cell.value === values[0]) row = sheet.getRow(index) })
  const target = row ?? sheet.getRow(sheet.rowCount + 1)
  values.forEach((v, i) => { target.getCell(i + 1).value = v })
  return target
}
export class LocalFileSink implements LedgerSink {
  constructor(readonly path: string) { }
  get destination() { return 'local:' + this.path }
  async upsert(entry: LedgerEntry) {
    await this.upsertBatch([entry])
  }
  async upsertBatch(entries: LedgerEntry[]) {
    await mkdir(dirname(this.path), { recursive: true })
    const book = new ExcelJS.Workbook()
    try {
      // readFile in ExcelJS replaces ENOENT with an untyped error.
      const data = await readFile(this.path)
      await book.xlsx.load(data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength))
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
    }
    const appointments = book.getWorksheet('Записи') ?? book.addWorksheet('Записи')
    const clients = book.getWorksheet('Клиенты') ?? book.addWorksheet('Клиенты')
    initSheet(appointments, bookingColumns)
    initSheet(clients, clientColumns)
    for (const entry of entries) {
      if (entry.appointment) {
        const row = upsert(appointments, entry.appointment)
        row.getCell(3).numFmt = 'yyyy-mm-dd'
        row.getCell(4).numFmt = 'hh:mm'
      }
      upsert(clients, entry.client)
    }
    writeSummary(book.getWorksheet('Сводка') ?? book.addWorksheet('Сводка'), appointments)
    book.calcProperties.fullCalcOnLoad = true
    const tmp = this.path + '.' + randomUUID() + '.tmp'
    try {
      await book.xlsx.writeFile(tmp)
      await rename(tmp, this.path)
    } finally {
      await rm(tmp, { force: true })
    }
  }
}
type ClientContact = Pick<Selectable<Client>, 'name' | 'phone' | 'username' | 'telegram_id' | 'no_show_count'>
type ClientCells = [id: string, name: string, phone: string, handle: string | null, visits: number, noShows: number, lastVisit: Date | null]

async function clientCells(db: Database, id: string, client: ClientContact, mask: boolean): Promise<ClientCells> {
  const visits = await db.selectFrom('appointment').select(eb => [eb.fn.countAll().as('count'), eb.fn.max('start_at').as('last')])
    .where('client_id', '=', id).where('status', '=', 'completed').executeTakeFirstOrThrow()
  const phone = mask && client.phone ? '••••' + client.phone.slice(-4) : client.phone
  return [id, client.name, phone, client.username ?? client.telegram_id, Number(visits.count), client.no_show_count, visits.last]
}

export async function ledgerEntry(db: Database, id: string, mask: boolean): Promise<LedgerEntry> {
  const r = await db.selectFrom('appointment as a').innerJoin('client as c', 'c.id', 'a.client_id')
    .innerJoin('staff as m', 'm.id', 'a.staff_id').selectAll('a').select(['m.name as staffName', 'm.timezone as zone',
      'c.name', 'c.phone', 'c.telegram_id', 'c.username', 'c.no_show_count']).where('a.id', '=', id).executeTakeFirstOrThrow()
  const segments = await db.selectFrom('appointment_service').selectAll().where('appointment_id', '=', id).orderBy('position').execute()
  const client = await clientCells(db, r.client_id, r, mask)
  const [, , phone, handle] = client
  const business = await db.selectFrom('business').select('default_language').where('id', '=', 1).executeTakeFirstOrThrow()
  const name = (value: unknown) => labels.parse(value)[business.default_language] ?? ''
  const local = DateTime.fromJSDate(r.start_at, { zone: r.zone })
  const date = new Date(Date.UTC(local.year, local.month - 1, local.day))
  const time = (local.hour * 3600 + local.minute * 60 + local.second) / 86400
  const digits = new Intl.NumberFormat('en', { style: 'currency', currency: r.currency }).resolvedOptions().maximumFractionDigits ?? 2
  const unit = 10 ** digits
  return {
    appointment: [id, r.created_at, date, time, r.zone, r.start_at.toISOString(), name(r.staffName),
      segments.map(s => name(s.name_snapshot)).join(' + '), segments.reduce((sum, s) => sum + s.duration_snapshot, 0),
      r.price_total / unit, r.currency, r.payment_status, r.deposit_required / unit, r.status, r.name, phone, handle, r.source, r.channel, r.client_comment, r.updated_at],
    client
  }
}
const batchSize = 50
const defaultDestination = 'local'

export async function drainLedgerBatch(db: Database, sink: LedgerSink, mask = false, resyncId?: string) {
  return db.transaction().execute(async tx => {
    // One writer across server processes and the CLI, independently of which jobs are due.
    if (resyncId) await sql`select pg_advisory_xact_lock(71800, 1)`.execute(tx)
    else {
      const lock = await sql<{ locked: boolean }>`select pg_try_advisory_xact_lock(71800, 1) as locked`.execute(tx)
      if (!lock.rows[0]?.locked) return 'busy'
    }
    let due = tx.selectFrom('sync_outbox').selectAll().where('status', '=', 'pending')
      .where('next_attempt_at', '<=', sql<Date>`statement_timestamp()`)
    if (resyncId) due = due.where('resync_id', '=', resyncId)
    const jobs = await due.orderBy('next_attempt_at').orderBy('id').limit(batchSize).forUpdate().execute()
    if (!jobs.length) return 'idle'
    const destination = sink.destination ?? defaultDestination
    const jobIds = jobs.map(job => job.id)
    const entries: LedgerEntry[] = []
    const seen = new Set<string>()
    for (const job of jobs) {
      const key = job.entity + ':' + job.entity_id
      if (seen.has(key)) continue
      seen.add(key)
      if (job.entity === 'appointment') {
        entries.push(await ledgerEntry(tx, job.entity_id, mask))
      } else if (job.entity === 'client') {
        const client = await tx.selectFrom('client').selectAll().where('id', '=', job.entity_id).executeTakeFirstOrThrow()
        entries.push({ appointment: null, client: await clientCells(tx, client.id, client, mask) })
      }
    }
    const entityIds = entries.flatMap(entry => [entry.appointment?.[0], entry.client[0]])
      .filter((id): id is string => typeof id === 'string')
    const known = sink.upsertBatch && entityIds.length ? await tx.selectFrom('sheet_rows').selectAll()
      .where('destination', '=', destination).where('entity_id', 'in', entityIds).execute() : []
    const hints = new Map(known.map(row => [sheetRowKey(row.sheet as LedgerSheet, row.entity_id), row.row_number]))
    let rows: SheetRow[] | void = undefined
    try {
      if (sink.upsertBatch) rows = await sink.upsertBatch(entries, hints)
      else for (const entry of entries) await sink.upsert(entry)
    } catch (error) {
      const message = safeLedgerError(error)
      const retryAfter = error instanceof LedgerSyncError ? error.retryAfterMs : 0
      await tx.updateTable('sync_outbox').set({
        attempts: sql`attempts + 1`,
        next_attempt_at: sql`clock_timestamp() + greatest(${retryAfter}::double precision / 1000,
          least(3600, power(2, least(attempts + 1, 12)))) * interval '1 second'`
      }).where('id', 'in', jobIds).execute()
      const failure = { last_error: message, last_error_at: sql<Date>`clock_timestamp()` }
      await tx.insertInto('ledger_sync_state').values({ destination, ...failure })
        .onConflict(c => c.column('destination').doUpdateSet(failure)).execute()
      return 'failed'
    }
    if (rows?.length) {
      await tx.insertInto('sheet_rows').values(rows.map(row => ({
        destination, sheet: row.sheet, entity_id: row.id, row_number: row.row
      }))).onConflict(c => c.columns(['destination', 'sheet', 'entity_id'])
        .doUpdateSet({ row_number: eb => eb.ref('excluded.row_number') })).execute()
    }
    await tx.updateTable('sync_outbox').set({ status: 'done', attempts: sql`attempts + 1` })
      .where('id', 'in', jobIds).execute()
    const success = { last_success_at: sql<Date>`clock_timestamp()` }
    await tx.insertInto('ledger_sync_state').values({ destination, ...success })
      .onConflict(c => c.column('destination').doUpdateSet(success)).execute()
    return 'synced'
  })
}

export async function syncNext(db: Database, sink: LedgerSink, mask = false) {
  return await drainLedgerBatch(db, sink, mask) === 'synced'
}
