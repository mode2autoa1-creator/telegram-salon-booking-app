import { ApiError, requireTeam, resolveRole } from '../access'
import { idParams } from '../core-contracts'
import type { Database } from '../db'
import { active, appointmentQuery, transition } from '../lifecycle'
import type { BookingChange } from '../notifier'
import { botText } from './i18n'
import type { TelegramIdentity } from './profile'

export interface CallbackReply {
  answer: string
  remove?: 'pressed' | 'all'
  append?: string
}
export type BookingCallback = (user: TelegramIdentity, data: string) => Promise<CallbackReply>

async function confirmVisit(db: Database, telegramId: number, reminderId: string, now: Date) {
  return db.transaction().execute(async tx => {
    const row = await appointmentQuery(tx).where('c.telegram_id', '=', String(telegramId))
      .where('a.id', '=', eb => eb.selectFrom('reminder').select('appointment_id').where('id', '=', reminderId))
      .forUpdate('a').executeTakeFirst()
    if (!row) throw new ApiError(404, 'not_found')
    const reminder = await tx.selectFrom('reminder').select('id').where('id', '=', reminderId)
      .where('kind', '=', 'appointment').where('status', 'in', ['dispatching', 'sent']).executeTakeFirst()
    if (!reminder || !active.includes(row.status) || +row.start_at <= +now)
      throw new ApiError(409, 'invalid_transition')
    if (!row.client_confirmed_at) {
      await tx.updateTable('appointment').set({ client_confirmed_at: now, updated_at: now })
        .where('id', '=', row.id).execute()
    }
    return { language: row.language, already: row.client_confirmed_at !== null }
  })
}

export function bookingCallback(db: Database, clock: () => Date, ownerIds?: string,
  changed?: (event: BookingChange) => void): BookingCallback {
  return async (user, data) => {
    const fallback = botText(user.languageCode ?? '').callback
    const [action, id, extra] = data.split(':')
    if (!id || extra !== undefined || !idParams.safeParse({ id }).success) return { answer: fallback.unavailable }
    try {
      if (action === 'visit') {
        const { language, already } = await confirmVisit(db, user.id, id, clock())
        const text = botText(language).callback
        return { answer: already ? text.already : text.visitConfirmed, remove: 'pressed' }
      }
      if (action !== 'approve' && action !== 'decline') return { answer: fallback.unavailable }
      const actor = await resolveRole(db, user.id, ownerIds)
      requireTeam(actor)
      const job = await db.selectFrom('staff_notification as n').innerJoin('appointment as a', 'a.id', 'n.appointment_id')
        .where('n.id', '=', id).where('n.status', 'in', ['dispatching', 'sent'])
        .selectAll('n').select('a.staff_id').executeTakeFirst()
      if (!job || (actor.role === 'staff' && job.staff_id !== actor.staffId)) return { answer: fallback.unavailable }
      const payment = job.kind === 'payment_claimed' || job.kind === 'payment_reminder'
      if (!payment && job.visit_status !== 'pending') return { answer: fallback.unavailable }
      const profile = await db.selectFrom('client').select('language').where('telegram_id', '=', String(user.id)).executeTakeFirst()
      const business = await db.selectFrom('business').select('default_language').orderBy('id').limit(1).executeTakeFirst()
      const text = botText(profile?.language ?? business?.default_language ?? user.languageCode ?? '').staffNotification
      const approval = action === 'approve'
      const message = payment ? (approval ? text.paymentApproved : text.paymentDeclined)
        : (approval ? text.approved : text.declined)
      const event = await transition(db, actor, job.appointment_id, approval ? 'confirm' : 'decline', clock(),
        approval ? undefined : message, payment ? 'held' : 'pending',
        { start: job.visit_at, statusChangedAt: job.visit_status_changed_at, paymentClaimed: payment })
      changed?.(event)
      return { answer: message, remove: 'all', append: message }
    } catch (error) {
      if (error instanceof ApiError || (error as { code?: string }).code === '55P03') return { answer: fallback.unavailable }
      throw error
    }
  }
}
