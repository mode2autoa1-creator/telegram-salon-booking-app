import { sql } from 'kysely'
import { DateTime } from 'luxon'
import { botLanguage, botText } from './bot/i18n'
import { setBotBlocked } from './bot/profile'
import type { Database } from './db'
import { active, appointmentQuery } from './lifecycle'
import type { DeliverMessage } from './notifier'
import { views } from './views'

export function digestWindow(now: Date, zone: string, time: string) {
  const local = DateTime.fromJSDate(now, { zone })
  const [hour, minute, second = 0] = time.split(':').map(Number)
  const scheduled = local.set({ hour, minute, second, millisecond: 0 })
  // For a repeated hour, use the first occurrence. Luxon advances through a DST gap.
  const first = Math.min(...scheduled.getPossibleOffsets().map(date => date.toMillis()))
  if (!scheduled.isValid || +now < first) return
  const tomorrow = local.plus({ days: 1 }).startOf('day')
  return {
    date: local.toISODate()!,
    from: tomorrow.toJSDate(),
    to: tomorrow.plus({ days: 1 }).startOf('day').toJSDate()
  }
}

function digestMessages(title: string, lines: string[]) {
  const messages: string[] = []
  let page = title
  for (const line of lines) {
    const text = line.slice(0, 3500)
    if (page.length + text.length + 1 > 4096) {
      messages.push(page)
      page = title
    }
    page += '\n' + text
  }
  messages.push(page)
  return messages
}

export async function sendDigests(db: Database, send: DeliverMessage, now: Date, skipEmpty: boolean) {
  const settings = await db.selectFrom('settings as cfg').innerJoin('business as b', 'b.id', 'cfg.business_id')
    .select(['digest_time', 'default_language']).where('cfg.business_id', '=', 1).executeTakeFirst()
  if (!settings?.digest_time) return 0
  const staff = await db.selectFrom('staff as s').leftJoin('client as c', 'c.telegram_id', 's.telegram_id')
    .select(['s.id', 's.timezone', 's.telegram_id', 'c.bot_blocked', 'c.language'])
    .where('s.is_active', '=', true).where('s.telegram_id', 'is not', null).execute()
  let delivered = 0
  for (const member of staff) {
    const window = digestWindow(now, member.timezone, settings.digest_time)
    if (!window || member.bot_blocked) continue
    const key = { staff_id: member.id, local_date: window.date }
    const existing = await db.selectFrom('staff_digest').select('status').where('staff_id', '=', key.staff_id)
      .where('local_date', '=', sql<Date>`${key.local_date}::date`).executeTakeFirst()
    if (existing) continue

    const rows = await appointmentQuery(db).where('a.staff_id', '=', member.id)
      .where('a.start_at', '>=', window.from).where('a.start_at', '<', window.to)
      .where('a.status', 'in', active).orderBy('a.start_at').orderBy('a.id').execute()
    const visits = await views(db, rows, true)
    const language = botLanguage(member.language ?? settings.default_language)
    const time = new Intl.DateTimeFormat(language, { timeStyle: 'short', timeZone: member.timezone })
    const lines = visits.map(visit => [time.format(new Date(visit.startAt)), visit.client?.name,
      ...visit.segments.map(({ name }) => name[language] ?? name.uk ?? name.en ?? Object.values(name)[0])]
      .filter(Boolean).join(' · '))
    const skipped = skipEmpty && !lines.length
    const text = botText(language)
    const messages = lines.length ? digestMessages(text.digest, lines) : [text.digest + '\n' + text.empty]
    const claimed = await db.insertInto('staff_digest').values({
      ...key, status: skipped ? 'skipped' : 'dispatching', last_error: skipped ? null : 'delivery_unconfirmed'
    }).onConflict(c => c.columns(['staff_id', 'local_date']).doNothing()).returning('staff_id').executeTakeFirst()
    if (!claimed || skipped) continue

    const telegramId = member.telegram_id!
    let outcome: Awaited<ReturnType<DeliverMessage>> = 'sent'
    for (const message of messages) {
      outcome = await send(telegramId, message)
      if (outcome !== 'sent') break
    }
    if (outcome === 'sent') delivered++
    await db.transaction().execute(async tx => {
      if (outcome === 'blocked') await setBotBlocked(tx, telegramId, true)
      await tx.updateTable('staff_digest').set({
        status: outcome === 'sent' ? 'sent' : 'failed', sent_at: outcome === 'sent' ? now : null,
        last_error: outcome === 'sent' ? null : outcome === 'blocked' ? 'bot_blocked' : 'telegram_failed'
      }).where('staff_id', '=', key.staff_id).where('local_date', '=', sql<Date>`${key.local_date}::date`).execute()
    })
  }
  return delivered
}
