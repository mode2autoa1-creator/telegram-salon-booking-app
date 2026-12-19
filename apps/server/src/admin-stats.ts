import { z } from 'zod'
import { statuses, workingIntervals, type AppointmentStatus } from '@app/shared'
import { ApiError, checkStaff, requireTeam, type Principal } from './access'
import type { Database } from './db'
import { civilDate, localDayBoundary } from './core-contracts'
import { labels } from './availability'
import { active } from './lifecycle'

export const statsQuery = z.object({ from: civilDate, to: civilDate, staffId: z.uuid().optional() })
  .refine(v => v.from <= v.to && Date.parse(v.to) - Date.parse(v.from) <= 365 * 86400000)

const occupiedStatuses = [...active, 'completed', 'no_show']

type Interval = { start: number; end: number }
type Revenue = Record<string, number>
type ServiceTotals = { serviceId: string | null; name: Record<string, string>; count: number; revenueByCurrency: Revenue }

function addRevenue(totals: Revenue, currency: string, amount: number) {
  totals[currency] = (totals[currency] ?? 0) + amount
}

function mergeIntervals(rows: Interval[], bounds: Interval) {
  const merged: Interval[] = []
  for (const row of rows.sort((a, b) => a.start - b.start)) {
    const start = Math.max(bounds.start, row.start)
    const end = Math.min(bounds.end, row.end)
    if (start >= end) continue
    const last = merged.at(-1)
    if (last && start <= last.end) last.end = Math.max(last.end, end)
    else merged.push({ start, end })
  }
  return merged
}

function intersect(a: Interval[], b: Interval[]) {
  const overlaps: Interval[] = []
  let i = 0, j = 0
  while (i < a.length && j < b.length) {
    const first = a[i]!, second = b[j]!
    const start = Math.max(first.start, second.start)
    const end = Math.min(first.end, second.end)
    if (start < end) overlaps.push({ start, end })
    if (first.end <= second.end) i++
    else j++
  }
  return overlaps
}
const minutes = (rows: Interval[]) => rows.reduce((sum, row) => sum + row.end - row.start, 0) / 60000

export async function stats(db: Database, user: Principal, input: z.infer<typeof statsQuery>) {
  requireTeam(user)
  if (input.staffId) checkStaff(user, input.staffId)
  const staffId = user.role === 'staff' ? user.staffId! : input.staffId
  return db.transaction().setIsolationLevel('repeatable read').execute(async tx => {
    const { timezone, currency } = await tx.selectFrom('business').select(['timezone', 'currency'])
      .where('id', '=', 1).executeTakeFirstOrThrow()
    const from = localDayBoundary(input.from, timezone)
    const until = localDayBoundary(input.to, timezone, true)
    const bounds = { start: from.toMillis(), end: until.toMillis() }
    const start = from.toJSDate(), end = until.toJSDate()

    let members = tx.selectFrom('staff').select(['id', 'name', 'timezone']).orderBy('priority').orderBy('id')
    let hours = tx.selectFrom('working_hours').select(['staff_id', 'weekday', 'start_time as start', 'end_time as end'])
    let blocks = tx.selectFrom('time_off').select(['staff_id', 'start_at', 'end_at'])
      .where('start_at', '<', end).where('end_at', '>', start)
    let appointments = tx.selectFrom('appointment').select(['staff_id', 'client_id', 'status', 'start_at', 'occupied_end', 'currency', 'price_total'])
      .where('start_at', '<', end).where(eb => eb.or([
        eb('start_at', '>=', start), eb.and([eb('occupied_end', '>', start), eb('status', 'in', occupiedStatuses)])
      ]))
    let segments = tx.selectFrom('appointment_service as s').innerJoin('appointment as a', 'a.id', 's.appointment_id')
      .select(['s.service_id', 's.name_snapshot', 's.price_snapshot', 'a.currency'])
      .where('a.status', '=', 'completed').where('a.start_at', '>=', start).where('a.start_at', '<', end)
      .orderBy('a.start_at', 'desc').orderBy('a.id').orderBy('s.position')
    if (staffId) {
      members = members.where('id', '=', staffId)
      hours = hours.where('staff_id', '=', staffId)
      blocks = blocks.where('staff_id', '=', staffId)
      appointments = appointments.where('staff_id', '=', staffId)
      segments = segments.where('a.staff_id', '=', staffId)
    }
    const staff = await members.execute()
    if (staffId && !staff.length) throw new ApiError(404, 'not_found')
    const workingHours = await hours.execute()
    const timeOff = await blocks.execute()
    const bookings = await appointments.execute()

    const statusCounts = Object.fromEntries(statuses.map(s => [s, 0])) as Record<AppointmentStatus, number>
    const revenueByCurrency: Revenue = Object.create(null)
    const visits = new Map<string, number>()
    for (const a of bookings) {
      if (a.start_at < start) continue
      statusCounts[a.status as AppointmentStatus]++
      if (a.status === 'completed') {
        addRevenue(revenueByCurrency, a.currency, a.price_total)
        visits.set(a.client_id, (visits.get(a.client_id) ?? 0) + 1)
      }
    }

    const utilization = staff.map(member => {
      const zone = member.timezone
      const first = from.setZone(zone).toISODate()!
      const last = until.minus({ milliseconds: 1 }).setZone(zone).toISODate()!
      const schedule = mergeIntervals(workingIntervals(workingHours.filter(h => h.staff_id === member.id),
        { from: first, to: last }, zone), bounds)
      const off = mergeIntervals(timeOff.filter(t => t.staff_id === member.id)
        .map(t => ({ start: +t.start_at, end: +t.end_at })), bounds)
      const occupied = mergeIntervals(bookings.filter(a => a.staff_id === member.id && occupiedStatuses.includes(a.status))
        .map(a => ({ start: +a.start_at, end: +a.occupied_end })), bounds)
      const unavailable = intersect(schedule, off)
      const scheduledBusy = intersect(schedule, occupied)
      const workingMinutes = minutes(schedule) - minutes(unavailable)
      const occupiedMinutes = minutes(scheduledBusy) - minutes(intersect(scheduledBusy, unavailable))
      return {
        staffId: member.id, name: labels.parse(member.name), workingMinutes, occupiedMinutes,
        rate: workingMinutes ? occupiedMinutes / workingMinutes : 0
      }
    })

    const serviceTotals = new Map<string, ServiceTotals>()
    for (const s of await segments.execute()) {
      const key = s.service_id ?? JSON.stringify(s.name_snapshot)
      let totals = serviceTotals.get(key)
      if (!totals) {
        totals = { serviceId: s.service_id, name: labels.parse(s.name_snapshot), count: 0, revenueByCurrency: Object.create(null) }
        serviceTotals.set(key, totals)
      }
      totals.count++
      addRevenue(totals.revenueByCurrency, s.currency, s.price_snapshot)
    }
    const ranked = [...serviceTotals.values()].map(s => ({ ...s, revenue: s.revenueByCurrency[currency] ?? 0 }))
    ranked.sort((a, b) => b.count - a.count || b.revenue - a.revenue)
    const resolved = statusCounts.completed + statusCounts.no_show
    return {
      statusCounts, currency, revenue: revenueByCurrency[currency] ?? 0, revenueByCurrency,
      noShowRate: resolved ? statusCounts.no_show / resolved : 0,
      repeatClients: [...visits.values()].filter(n => n >= 2).length,
      utilization, topServices: ranked.slice(0, 10),
      topServicesByRevenue: [...ranked].sort((a, b) => b.revenue - a.revenue || b.count - a.count).slice(0, 10)
    }
  })
}
