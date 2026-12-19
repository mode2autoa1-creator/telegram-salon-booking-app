import type { Transaction } from 'kysely'
import type { z } from 'zod'
import { canTransition, type AppointmentStatus } from '@app/shared'
import type { changeInput } from './core-contracts'
import { ApiError, lockStaff, requireTeam, type Principal } from './access'
import { configuration, labels } from './availability'
import type { Database } from './db'
import type { DB } from './database'
import { queueStaffEvent, recordEvent, reminders } from './events'
import { chooseTime } from './manual'

type Tx = Transaction<DB>
type Settings = Awaited<ReturnType<typeof configuration>>['settings']
export const active = ['held', 'pending', 'confirmed']
export function appointmentQuery(db: Database) {
  return db.selectFrom('appointment as a').innerJoin('client as c', 'c.id', 'a.client_id')
    .selectAll('a').select(['c.language', 'c.telegram_id as clientTelegramId', 'c.name as clientName', 'c.phone as clientPhone'])
}
async function locked(tx: Tx, user: Principal, id: string, personal: boolean, expected?: AppointmentStatus) {
  let query = appointmentQuery(tx).where('a.id', '=', id)
  if (personal || user.role === 'client') query = query.where('c.telegram_id', '=', String(user.telegramId))
  else if (user.role === 'staff') query = query.where('a.staff_id', '=', user.staffId!)
  const a = await query.forUpdate('a').noWait().executeTakeFirst()
  if (!a) throw new ApiError(404, 'not_found')
  if (expected && a.status !== expected) throw new ApiError(409, 'invalid_transition')
  return a
}
type Appointment = Awaited<ReturnType<typeof locked>>
async function checkWindow(tx: Tx, a: Appointment, now: Date, settings: Settings) {
  if (+a.start_at - +now > settings.cancel_window_hours * 3600000) return
  const staff = await tx.selectFrom('staff').select(['name', 'telegram_id']).where('id', '=', a.staff_id).executeTakeFirstOrThrow()
  const business = await tx.selectFrom('business').select('contacts').where('id', '=', 1).executeTakeFirstOrThrow()
  throw new ApiError(403, 'cancel_window_closed', { contact: { name: staff.name,
    url: staff.telegram_id ? 'tg://user?id=' + staff.telegram_id : business.contacts } })
}
export async function applyStatus(tx: Tx, a: Appointment, status: AppointmentStatus, user: Principal | null,
  now: Date, reason?: string, paymentStatus = a.payment_status) {
  await tx.updateTable('appointment').set({ status, updated_at: now, status_changed_at: now,
    cancel_reason: reason, payment_status: paymentStatus, hold_expires_at: null }).where('id', '=', a.id).execute()
  if (!active.includes(status)) await reminders(tx, a.id, a.start_at, [], now)
  if (a.status === 'no_show' || status === 'no_show') {
    await tx.selectFrom('client').select('id').where('id', '=', a.client_id).forNoKeyUpdate().executeTakeFirstOrThrow()
    const total = await tx.selectFrom('appointment').select(eb => eb.fn.countAll().as('n'))
      .where('client_id', '=', a.client_id).where('status', '=', 'no_show').executeTakeFirstOrThrow()
    await tx.updateTable('client').set({ no_show_count: Number(total.n) }).where('id', '=', a.client_id).execute()
  }
  await recordEvent(tx, a.id, 'transition', user, { from: a.status, to: status, reasonProvided: reason !== undefined, paymentStatus }, now)
  if (status === 'cancelled_by_client') await queueStaffEvent(tx, a.id, 'cancelled', now)
  if (status === 'pending') await queueStaffEvent(tx, a.id, 'created', now)
  return { id: a.id, status, action: 'transition', language: a.language, reason }
}
type Action = z.infer<typeof changeInput>['action'] | 'client_cancel' | 'claim'
export async function transition(db: Database, user: Principal, id: string, action: Action, now: Date,
  reason?: string, expected?: AppointmentStatus,
  button?: { start: Date; statusChangedAt: Date; paymentClaimed: boolean }) {
  return db.transaction().execute(async tx => {
    const personal = action === 'client_cancel' || action === 'claim'
    const a = await locked(tx, user, id, personal, expected)
    if (!personal) requireTeam(user)
    const { settings } = await configuration(tx)
    const payment = a.status === 'held' ? await tx.selectFrom('payment').select('status')
      .where('appointment_id', '=', id).forUpdate().executeTakeFirst() : undefined
    let paymentStatus = payment?.status ?? a.payment_status
    if (button && (+a.start_at !== +button.start || +a.status_changed_at !== +button.statusChangedAt ||
      (button.paymentClaimed ? paymentStatus !== 'claimed' : +a.start_at <= +now)))
      throw new ApiError(409, 'invalid_transition')
    if (action === 'claim') {
      if (a.status !== 'held' || paymentStatus !== 'pending' || !payment || !a.hold_expires_at || +a.hold_expires_at <= +now)
        throw new ApiError(409, 'invalid_transition')
      await tx.updateTable('payment').set({ status: 'claimed', updated_at: now }).where('appointment_id', '=', id).execute()
      await tx.updateTable('appointment').set({ payment_status: 'claimed', updated_at: now }).where('id', '=', id).execute()
      await recordEvent(tx, id, 'payment_claimed', user, { from: 'pending', to: 'claimed' }, now)
      await queueStaffEvent(tx, id, 'payment_claimed', now)
      await queueStaffEvent(tx, id, 'payment_reminder', now)
      return { id, status: 'held' as const, action: 'payment_claimed', language: a.language }
    }
    if (action === 'decline' && !['held', 'pending'].includes(a.status)) throw new ApiError(409, 'invalid_transition')
    const targets = { complete: 'completed', no_show: 'no_show', client_cancel: 'cancelled_by_client',
      cancel: 'cancelled_by_staff', decline: 'cancelled_by_staff', confirm: 'confirmed' } as const
    const waive = action === 'confirm' && a.status === 'held' && paymentStatus !== 'claimed'
    const target = waive && !settings.auto_confirm ? 'pending' : targets[action]
    if (!canTransition(a.status as AppointmentStatus, target, personal ? 'client' : user.role, { now, startAt: a.start_at,
      correctionHours: settings.status_correction_hours, paymentStatus, autoConfirm: settings.auto_confirm }))
      throw new ApiError(409, 'invalid_transition')
    if (personal) await checkWindow(tx, a, now, settings)
    if (payment && a.status === 'held') {
      paymentStatus = action === 'confirm' && !waive ? 'confirmed' : 'failed'
      await tx.updateTable('payment').set({ status: paymentStatus, updated_at: now }).where('appointment_id', '=', id).execute()
    }
    return applyStatus(tx, a, target, user, now, reason, paymentStatus)
  })
}
export async function reschedule(db: Database, user: Principal, id: string, start: Date, now: Date, expected?: AppointmentStatus) {
  return db.transaction().execute(async tx => {
    const a = await locked(tx, user, id, false, expected)
    if (!active.includes(a.status)) throw new ApiError(409, 'invalid_transition')
    const { settings } = await configuration(tx)
    if (user.role === 'client') await checkWindow(tx, a, now, settings)
    if (+start === +a.start_at) throw new ApiError(400, 'unchanged_start')
    const member = await lockStaff(tx, a.staff_id)
    if (!member.is_active) throw new ApiError(409, 'staff_inactive')
    const staff = { id: member.id, name: labels.parse(member.name), priority: member.priority, timezone: member.timezone }
    const segments = await tx.selectFrom('appointment_service').selectAll().where('appointment_id', '=', id).orderBy('position').execute()
    const quote = { segments: segments.map(s => ({ serviceId: s.service_id, name: labels.parse(s.name_snapshot),
      durationMin: s.duration_snapshot, price: s.price_snapshot })), bufferMin: a.buffer_min,
      priceTotal: a.price_total, currency: a.currency, depositRequired: a.deposit_required }
    const slot = await chooseTime(tx, staff, quote, start, now, settings, user.role !== 'client', id)
    const pending = canTransition(a.status as AppointmentStatus, 'pending', user.role, {
      now, startAt: start, rescheduling: true, autoConfirm: settings.auto_confirm
    }) && a.status === 'confirmed'
    const status = pending ? 'pending' : a.status as AppointmentStatus
    await tx.updateTable('appointment').set({ start_at: start, end_at: slot.endAt, occupied_end: slot.occupiedEnd, status,
      status_changed_at: pending ? now : a.status_changed_at, updated_at: now, client_confirmed_at: null }).where('id', '=', id).execute()
    await reminders(tx, id, start, settings.reminder_offsets_min, now)
    await recordEvent(tx, id, 'reschedule', user, { oldStart: a.start_at.toISOString(), newStart: start.toISOString(),
      from: a.status, to: status }, now)
    if (user.role === 'client') await queueStaffEvent(tx, id, 'rescheduled', now)
    else if (status === 'pending') await queueStaffEvent(tx, id, 'rescheduled_by_staff', now)
    return { id, startAt: slot.startAt, endAt: slot.endAt, occupiedEnd: slot.occupiedEnd, status, action: 'reschedule', language: a.language }
  })
}

export async function expireNext(db: Database, now: Date) {
  return db.transaction().execute(async tx => {
    const { settings } = await configuration(tx)
    const timeout = settings.pending_timeout_hours
    const deadline = timeout === null ? null : new Date(+now - timeout * 3600000)
    const a = await appointmentQuery(tx).where(eb => eb.or([
      eb.and([eb('a.status', '=', 'held'), eb('a.hold_expires_at', '<=', now),
        eb.not(eb.exists(eb.selectFrom('payment as p').select('p.id').whereRef('p.appointment_id', '=', 'a.id').where('p.status', '=', 'claimed'))),
        eb('a.payment_status', '!=', 'claimed')]),
      eb.and([eb('a.status', '=', 'pending'), eb.or([eb('a.start_at', '<=', now),
        ...(deadline ? [eb('a.status_changed_at', '<=', deadline)] : [])])])
    ])).orderBy('a.start_at').orderBy('a.id').limit(1).forUpdate('a').skipLocked().executeTakeFirst()
    if (!a || !canTransition(a.status as AppointmentStatus, 'expired', 'worker', { now, startAt: a.start_at, paymentStatus: a.payment_status })) return
    let paymentStatus = a.payment_status
    if (a.status === 'held') {
      const changed = await tx.updateTable('payment').set({ status: 'failed', updated_at: now })
        .where('appointment_id', '=', a.id).where('status', '=', 'pending').returning('status').executeTakeFirst()
      paymentStatus = changed?.status ?? paymentStatus
    }
    return applyStatus(tx, a, 'expired', null, now, undefined, paymentStatus)
  })
}
