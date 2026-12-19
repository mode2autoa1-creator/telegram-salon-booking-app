import { DateTime } from 'luxon'
import { labels } from './availability'
import { appointmentQuery, active } from './lifecycle'
import { ApiError, type Principal } from './access'
import type { Database } from './db'

type Row = Awaited<ReturnType<ReturnType<typeof appointmentQuery>['execute']>>[number]
export interface AppointmentView {
  id: string; status: string; startAt: string; endAt: string; occupiedEnd: string; bufferMin: number
  staff: { id: string; name: Record<string, string>; timezone: string }
  segments: { serviceId: string | null; name: Record<string, string>; durationMin: number; price: number }[]
  priceTotal: number; currency: string; depositRequired: number; paymentStatus: string; holdExpiresAt: string | null
  source: string; channel: string; comment: string | null; cancelReason: string | null
  depositRequisites?: string | null; depositLink?: string | null
  clientConfirmedAt?: string | null
  client?: { id: string; name: string; phone: string; telegramId: string | null; noShowCount: number; botBlocked: boolean }
}

/** Builds API views. Client details are included for staff and owner only. */
export async function views(db: Database, rows: Row[], team: boolean): Promise<AppointmentView[]> {
  if (!rows.length) return []
  const ids = rows.map(r => r.id)
  const segments = await db.selectFrom('appointment_service').selectAll().where('appointment_id', 'in', ids).orderBy('position').execute()
  const staff = await db.selectFrom('staff').select(['id', 'name', 'timezone']).where('id', 'in', [...new Set(rows.map(r => r.staff_id))]).execute()
  const clients = team ? await db.selectFrom('client').select(['id', 'name', 'phone', 'telegram_id', 'no_show_count', 'bot_blocked'])
    .where('id', 'in', [...new Set(rows.map(r => r.client_id))]).execute() : []
  return rows.map(r => {
    const member = staff.find(s => s.id === r.staff_id)!
    const client = clients.find(c => c.id === r.client_id)
    return {
      id: r.id, status: r.status, startAt: r.start_at.toISOString(), endAt: r.end_at.toISOString(), occupiedEnd: r.occupied_end.toISOString(),
      bufferMin: r.buffer_min, staff: { id: member.id, name: labels.parse(member.name), timezone: member.timezone },
      segments: segments.filter(s => s.appointment_id === r.id).map(s => ({ serviceId: s.service_id, name: labels.parse(s.name_snapshot),
        durationMin: s.duration_snapshot, price: s.price_snapshot })),
      priceTotal: r.price_total, currency: r.currency, depositRequired: r.deposit_required, paymentStatus: r.payment_status,
      holdExpiresAt: r.hold_expires_at?.toISOString() ?? null, source: r.source, channel: r.channel, comment: r.client_comment,
      cancelReason: r.cancel_reason,
      ...(team ? { clientConfirmedAt: r.client_confirmed_at?.toISOString() ?? null } : {}),
      ...(client ? { client: { id: client.id, name: client.name, phone: client.phone, telegramId: client.telegram_id,
        noShowCount: client.no_show_count, botBlocked: client.bot_blocked } } : {})
    }
  })
}
export async function mine(db: Database, user: Principal, scope: 'upcoming' | 'past', now: Date) {
  let q = appointmentQuery(db).where('c.telegram_id', '=', String(user.telegramId))
  q = scope === 'upcoming' ? q.where('a.status', 'in', active).where('a.end_at', '>=', now).orderBy('a.start_at')
    : q.where(eb => eb.or([eb('a.status', 'not in', active), eb('a.end_at', '<', now)])).orderBy('a.start_at', 'desc').limit(100)
  return views(db, await q.execute(), false)
}

export async function mineWithDeposit(db: Database, user: Principal, scope: 'upcoming' | 'past', now: Date) {
  const appointments = await mine(db, user, scope, now)
  const awaitingDeposit = appointments.filter(a => a.status === 'held' && ['pending', 'claimed'].includes(a.paymentStatus))
  if (awaitingDeposit.length) {
    const settings = await db.selectFrom('settings').select(['deposit_requisites', 'deposit_link'])
      .where('business_id', '=', 1).executeTakeFirstOrThrow()
    for (const appointment of awaitingDeposit) {
      appointment.depositRequisites = settings.deposit_requisites
      appointment.depositLink = settings.deposit_link
    }
  }
  return appointments
}
export async function schedule(db: Database, user: Principal, range: { from: string; to: string; staffId?: string }, zone: string) {
  if (user.role === 'client') throw new ApiError(403, 'forbidden')
  const bound = (s: string, end: boolean) => /^\d{4}-\d\d-\d\d$/.test(s)
    ? DateTime.fromISO(s, { zone })[end ? 'endOf' : 'startOf']('day').toJSDate() : new Date(s)
  let q = appointmentQuery(db).where('a.start_at', '>=', bound(range.from, false)).where('a.start_at', '<=', bound(range.to, true))
    .orderBy('a.start_at').limit(500)
  if (user.role === 'staff') q = q.where('a.staff_id', '=', user.staffId!)
  else if (range.staffId) q = q.where('a.staff_id', '=', range.staffId)
  if (user.role === 'staff' && range.staffId && range.staffId !== user.staffId) throw new ApiError(404, 'not_found')
  return views(db, await q.execute(), true)
}
