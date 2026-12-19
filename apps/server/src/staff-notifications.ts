import { botText } from './bot/i18n'
import { setBotBlocked } from './bot/profile'
import type { Database } from './db'
import { queueStaffEvent, type StaffEvent } from './events'
import type { DeliverMessage } from './notifier'
import { deliveryResult, visitTime } from './reminders'

async function claimStaffNotification(db: Database, now: Date, repeatMin: number) {
  return db.transaction().execute(async tx => {
    const job = await tx.selectFrom('staff_notification as n').innerJoin('appointment as a', 'a.id', 'n.appointment_id')
      .innerJoin('staff as s', 's.id', 'a.staff_id').leftJoin('client as sc', 'sc.telegram_id', 's.telegram_id')
      .selectAll('n').select(['a.start_at', 'a.status as currentStatus', 'a.status_changed_at', 'a.payment_status',
        's.telegram_id', 's.timezone', 's.is_active', 'sc.language', 'sc.bot_blocked'])
      .select(eb => eb.selectFrom('business').select('default_language').orderBy('id').limit(1).as('defaultLanguage'))
      .where('n.status', '=', 'pending')
      .where(eb => eb.and([
        eb.or([eb('n.next_attempt_at', 'is', null), eb('n.next_attempt_at', '<=', now)]),
        eb.or([eb.and([eb('n.kind', '=', 'payment_reminder'), eb('n.send_at', '<=', new Date(+now - repeatMin * 60000))]),
          eb.and([eb('n.kind', '!=', 'payment_reminder'), eb('n.send_at', '<=', now)])])
      ]))
      .orderBy('n.send_at').orderBy('n.id').limit(1).forUpdate('n').skipLocked().executeTakeFirst()
    if (!job) return

    const repeat = job.kind === 'payment_reminder'
    const payment = repeat || job.kind === 'payment_claimed'
    const awaitingPayment = job.currentStatus === 'held' && job.payment_status === 'claimed'
    const skip = !job.telegram_id || job.bot_blocked === true || !job.is_active || (payment && !awaitingPayment)
    const attempts = job.attempts + 1
    if (repeat && job.attempts === 0 && awaitingPayment && job.is_active) {
      await queueStaffEvent(tx, job.appointment_id, 'payment_reminder', now)
    }
    // The repeat stays valid after a reschedule. Bind the button to the visit shown in this message.
    const visitAt = repeat ? job.start_at : job.visit_at
    const statusChangedAt = repeat ? job.status_changed_at : job.visit_status_changed_at
    await tx.updateTable('staff_notification').set(skip
      ? { status: 'skipped', last_error: job.bot_blocked ? 'bot_blocked' : null }
      : { status: 'dispatching', attempts, next_attempt_at: null, last_error: 'delivery_unconfirmed',
        visit_at: visitAt, visit_status_changed_at: statusChangedAt })
      .where('id', '=', job.id).execute()
    return { job, skip, attempts, payment, visitAt, statusChangedAt }
  })
}

export async function sendNextStaffNotification(db: Database, send: DeliverMessage, clock: () => Date, repeatMin: number) {
  const now = clock()
  const claim = await claimStaffNotification(db, now, repeatMin)
  if (!claim) return false
  if (claim.skip) return true
  const { job, attempts, payment, visitAt, statusChangedAt } = claim
  const language = job.language ?? job.defaultLanguage ?? 'uk'
  const text = botText(language)
  const title = job.kind === 'created' ? text.notification.created.staff : text.staffNotification[job.kind as Exclude<StaffEvent, 'created'>]
  const message = [title, visitTime(visitAt, language, job.timezone)].join('\n')
  const current = +visitAt === +job.start_at && +statusChangedAt === +job.status_changed_at
  const pending = job.visit_status === 'pending' && job.currentStatus === 'pending' && +job.start_at > +now
  const keyboard = current && (pending || payment) ? { inline_keyboard: [[
    { text: payment ? text.staffNotification.approvePayment : text.staffNotification.approve, callback_data: 'approve:' + job.id },
    { text: text.staffNotification.decline, callback_data: 'decline:' + job.id }
  ]] } : undefined
  const outcome = await send(job.telegram_id!, message, keyboard)
  await db.transaction().execute(async tx => {
    if (outcome === 'blocked') await setBotBlocked(tx, job.telegram_id!, true)
    await tx.updateTable('staff_notification').set(deliveryResult(outcome, attempts, clock()))
      .where('id', '=', job.id).execute()
  })
  return true
}
