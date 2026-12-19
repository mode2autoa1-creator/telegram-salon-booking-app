import type { FastifyBaseLogger } from 'fastify'
import type { InlineKeyboardMarkup } from 'grammy/types'
import type { AppointmentStatus, Receipt } from '@app/shared'
import { botText } from './bot/i18n'
import { setBotBlocked } from './bot/profile'
import type { Database } from './db'

export interface BookingChange {
  id: string; status: AppointmentStatus; action: string; language: string; reason?: string
}
export interface Notifier {
  created(receipt: Receipt, language: string): void
  changed(event: BookingChange): void
  flush?(): Promise<void>
}
export class LogNotifier implements Notifier {
  readonly deliver: DeliverMessage = async () => {
    this.log.info('Worker notification delivered in log mode')
    return 'sent'
  }
  constructor(private log: FastifyBaseLogger) { }
  created(receipt: Receipt, language: string) {
    const { client, staff } = botText(language).notification.created
    this.log.info({ appointmentId: receipt.id, recipient: 'client' }, client)
    this.log.info({ appointmentId: receipt.id, recipient: 'staff' }, staff)
  }
  changed(event: BookingChange) {
    const { client, staff } = botText(event.language).notification.changed
    const fields = { appointmentId: event.id, action: event.action, status: event.status }
    this.log.info({ ...fields, recipient: 'client' }, client)
    this.log.info({ ...fields, recipient: 'staff' }, staff)
  }
}

export type Delivery = 'sent' | 'blocked' | 'retry' | 'failed'
export type DeliverMessage = (telegramId: string, message: string, keyboard?: InlineKeyboardMarkup) => Promise<Delivery>

export class TelegramNotifier implements Notifier {
  private readonly pending = new Set<Promise<void>>()

  constructor(private db: Database, private send: DeliverMessage, private log: FastifyBaseLogger, private durableStaff = false) { }

  created(receipt: Receipt) {
    this.enqueue(receipt.id, 'created')
  }

  changed(event: BookingChange) {
    this.enqueue(event.id, 'changed')
  }

  async flush() {
    await Promise.all(this.pending)
  }

  private enqueue(id: string, event: 'created' | 'changed') {
    const task = this.notify(id, event).catch(() => { this.log.error('Telegram notification failed') })
      .finally(() => { this.pending.delete(task) })
    this.pending.add(task)
  }

  private async notify(id: string, event: 'created' | 'changed') {
    const row = await this.db.selectFrom('appointment as a')
      .innerJoin('client as c', 'c.id', 'a.client_id')
      .innerJoin('staff as s', 's.id', 'a.staff_id')
      .leftJoin('client as sc', 'sc.telegram_id', 's.telegram_id')
      .select(['c.telegram_id as clientId', 'c.language as clientLanguage', 'c.bot_blocked as clientBlocked',
        's.telegram_id as staffId', 'sc.language as staffLanguage', 'sc.bot_blocked as staffBlocked'])
      .select(eb => eb.selectFrom('business').select('default_language').orderBy('id').limit(1).as('defaultLanguage'))
      .where('a.id', '=', id).executeTakeFirst()
    if (!row) return
    await Promise.all([
      this.deliver(row.clientId, row.clientBlocked, botText(row.clientLanguage).notification[event].client),
      !this.durableStaff && row.clientId !== row.staffId
        ? this.deliver(row.staffId, row.staffBlocked, botText(row.staffLanguage ?? row.defaultLanguage ?? 'uk').notification[event].staff)
        : undefined
    ])
  }

  private async deliver(id: string | null, blocked: boolean | null, text: string) {
    if (!id || blocked) return
    let outcome = await this.send(id, text)
    if (outcome === 'retry') outcome = await this.send(id, text)
    if (outcome === 'blocked') await setBotBlocked(this.db, id, true)
    if (outcome === 'failed' || outcome === 'retry') this.log.warn('Telegram notification was not delivered')
  }
}
