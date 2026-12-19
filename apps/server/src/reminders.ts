import type { InlineKeyboardButton } from 'grammy/types'
import { sql } from 'kysely'
import { botLanguage, botText } from './bot/i18n'
import { setBotBlocked } from './bot/profile'
import type { Database } from './db'
import { active } from './lifecycle'
import type { DeliverMessage, Delivery } from './notifier'

const maxAttempts = 3

export function visitTime(start: Date, language: string, zone: string) {
  const date = new Intl.DateTimeFormat(botLanguage(language), {
    dateStyle: 'short', timeStyle: 'short', timeZone: zone
  }).format(start)
  return date + ' (' + zone + ')'
}

async function claimReminder(db: Database, now: Date) {
  return db.transaction().execute(async tx => {
    const due = await tx.selectFrom('reminder as r').innerJoin('appointment as a', 'a.id', 'r.appointment_id')
      .innerJoin('client as c', 'c.id', 'a.client_id').innerJoin('staff as s', 's.id', 'a.staff_id')
      .select(['r.id', 'r.attempts', 'a.status', 'a.start_at', 'c.telegram_id', 'c.bot_blocked', 'c.language',
        'c.timezone as clientZone', 's.timezone as staffZone'])
      .where('r.kind', '=', 'appointment').where('r.status', '=', 'pending')
      .where(sql<Date>`coalesce(r.next_attempt_at, r.send_at)`, '<=', now)
      .orderBy(sql`coalesce(r.next_attempt_at, r.send_at)`).orderBy('r.id')
      .limit(1).forUpdate('r').skipLocked().executeTakeFirst()
    if (!due) return
    const skip = !active.includes(due.status) || +due.start_at <= +now || !due.telegram_id || due.bot_blocked
    const attempts = due.attempts + 1
    await tx.updateTable('reminder').set(skip
      ? { status: 'skipped', last_error: due.bot_blocked ? 'bot_blocked' : null }
      : { status: 'dispatching', attempts, next_attempt_at: null, last_error: 'delivery_unconfirmed' })
      .where('id', '=', due.id).execute()
    return { due, skip, attempts }
  })
}

export async function sendNextReminder(db: Database, send: DeliverMessage, clock: () => Date, publicUrl?: string) {
  const claimed = await claimReminder(db, clock())
  if (!claimed) return false
  if (claimed.skip) return true
  const { due, attempts } = claimed
  const current = await db.selectFrom('reminder').select('id').where('id', '=', due.id)
    .where('status', '=', 'dispatching').executeTakeFirst()
  if (!current) return true
  const id = due.telegram_id!
  const [staffTime, clientTime] = [due.staffZone, due.clientZone].map(zone => visitTime(due.start_at, due.language, zone))
  const text = botText(due.language)
  const message = [text.reminder, staffTime, ...(clientTime !== staffTime ? [clientTime] : [])].join('\n')
  // Record the attempt before calling Telegram. After a lost response or process crash,
  // replaying an uncertain send could create a duplicate.
  const buttons: InlineKeyboardButton[] = [{ text: text.callback.confirmVisit, callback_data: 'visit:' + due.id }]
  if (publicUrl) {
    const url = new URL(publicUrl)
    if (url.protocol === 'https:') {
      url.searchParams.set('view', 'mine')
      buttons.push({ text: text.callback.reschedule, web_app: { url: url.href } })
    }
  }
  const outcome = await send(id, message, { inline_keyboard: [buttons] })
  const now = clock()
  await db.transaction().execute(async tx => {
    if (outcome === 'blocked') await setBotBlocked(tx, id, true)
    await tx.updateTable('reminder').set(deliveryResult(outcome, attempts, now))
      .where('id', '=', due.id).where('status', '=', 'dispatching').execute()
  })
  return true
}

export function deliveryResult(outcome: Delivery, attempts: number, now: Date) {
  return outcome === 'sent'
      ? { status: 'sent', sent_at: now, last_error: null }
      : outcome === 'retry' && attempts < maxAttempts
        ? { status: 'pending', next_attempt_at: new Date(+now + 60000 * 2 ** (attempts - 1)), last_error: 'telegram_retry' }
        : { status: 'failed', last_error: outcome === 'blocked' ? 'bot_blocked' : 'telegram_failed' }
}
