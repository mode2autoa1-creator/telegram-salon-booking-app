import { DateTime } from 'luxon'
import { z } from 'zod'
import { calculateSlots, rangeForStaff, type Catalog, type Member, type Quote, type Range, type Schedule } from '@app/shared'
import type { Database } from './db'

export const labels = z.record(z.string(), z.string())
export async function configuration(db: Database) {
  const business = await db.selectFrom('business').selectAll().where('id', '=', 1).executeTakeFirstOrThrow()
  const settings = await db.selectFrom('settings').selectAll().where('business_id', '=', 1).executeTakeFirstOrThrow()
  return { business, settings }
}
export async function catalog(db: Database): Promise<Catalog> {
  const { business: b, settings } = await configuration(db)
  const services = await db.selectFrom('service').selectAll().where('is_active', '=', true).orderBy('sort_order').orderBy('id').execute()
  return {
    business: {
      name: b.name, currency: b.currency, defaultLanguage: b.default_language, languages: b.enabled_languages,
      timezone: b.timezone, policyUrl: b.policy_url, description: b.description,
      address: b.address, mapUrl: b.map_url, contacts: b.contacts
    }, maxAdvanceDays: settings.max_advance_days,
    services: services.map(s => ({
      id: s.id, name: labels.parse(s.name), description: labels.parse(s.description),
      durationMin: s.duration_min, bufferMin: s.buffer_min, price: s.price_amount
    }))
  }
}

export async function offerings(db: Database, serviceIds: string[], staffId: string) {
  let query = db.selectFrom('staff_service as link')
    .innerJoin('staff as m', 'm.id', 'link.staff_id').innerJoin('service as s', 's.id', 'link.service_id')
    .where('s.is_active', '=', true).where('m.is_active', '=', true).where('s.id', 'in', serviceIds)
    .select(['m.id as staffId', 'm.name as staffName', 'm.timezone', 'm.priority', 's.id', 's.name', 's.duration_min',
      's.price_amount', 's.deposit_type', 's.deposit_value', 's.buffer_min', 'link.price_override', 'link.duration_override'])
  if (staffId !== 'any') query = query.where('m.id', '=', staffId)
  const rows = await query.orderBy('m.priority').orderBy('m.id').execute()
  const groups = new Map<string, typeof rows>()
  for (const row of rows) {
    const group = groups.get(row.staffId) ?? []
    group.push(row)
    groups.set(row.staffId, group)
  }
  return [...groups.values()].filter(group => group.length === serviceIds.length).map(group => {
    const first = group[0]!
    const staff: Member = { id: first.staffId, name: labels.parse(first.staffName), timezone: first.timezone, priority: first.priority }
    const ordered = serviceIds.map(id => group.find(row => row.id === id)!)
    const segments = ordered.map(s => ({
      serviceId: s.id, name: labels.parse(s.name), durationMin: s.duration_override ?? s.duration_min,
      bufferMin: s.buffer_min, price: s.price_override ?? s.price_amount
    }))
    const depositRequired = ordered.reduce((sum, s, i) => {
      const price = segments[i]!.price
      if (s.deposit_type === 'fixed') return sum + Math.min(price, s.deposit_value)
      return s.deposit_type === 'percent' ? sum + Math.round(price * s.deposit_value / 100) : sum
    }, 0)
    return {
      staff, segments, bufferMin: ordered.at(-1)!.buffer_min, depositRequired,
      priceTotal: segments.reduce((sum, s) => sum + s.price, 0)
    }
  })
}
export async function eligibleStaff(db: Database, serviceIds: string[]) {
  return (await offerings(db, serviceIds, 'any')).map(row => row.staff)
}
export async function availability(db: Database, serviceIds: string[], staffId: string, when: Range | Date, now: Date) {
  const { business, settings } = await configuration(db)
  const members = await offerings(db, serviceIds, staffId)
  const schedules: Schedule[] = []
  for (const member of members) {
    const { staff, ...cost } = member
    schedules.push(await scheduleFor(db, staff, { ...cost, currency: business.currency }, when))
  }
  const rules = { step: settings.slot_step_min, noticeHours: settings.min_notice_hours, advanceDays: settings.max_advance_days }
  return { slots: calculateSlots(schedules, when, rules, +now), settings, business }
}

export async function scheduleFor(db: Database, staff: Member, quote: Quote, when: Range | Date, excludeId?: string): Promise<Schedule> {
  const zone = staff.timezone
  const range = rangeForStaff(when, zone)
  const from = DateTime.fromISO(range.from, { zone }).startOf('day').toJSDate()
  const until = DateTime.fromISO(range.to, { zone }).plus({ days: 1, minutes: quote.bufferMin }).toJSDate()
  let appointments = db.selectFrom('appointment').select(['start_at', 'occupied_end', 'status'])
    .where('staff_id', '=', staff.id).where('status', 'in', ['held', 'pending', 'confirmed', 'completed', 'no_show'])
    .where('start_at', '<', until).where('occupied_end', '>', from)
  if (excludeId) appointments = appointments.where('id', '!=', excludeId)
  const rows = await appointments.execute()
  const blocks = await db.selectFrom('time_off').select(['start_at', 'end_at'])
    .where('staff_id', '=', staff.id).where('start_at', '<', until).where('end_at', '>', from).execute()
  const hours = await db.selectFrom('working_hours').selectAll().where('staff_id', '=', staff.id).execute()
  const dailyCount: Record<string, number> = {}
  for (const r of rows) {
    const day = DateTime.fromJSDate(r.start_at, { zone }).toISODate()!
    dailyCount[day] = (dailyCount[day] ?? 0) + 1
  }
  return {
    staff, quote, dailyCount, busy: [
      ...rows.filter(r => r.status !== 'completed' && r.status !== 'no_show').map(r => ({ start: +r.start_at, end: +r.occupied_end })),
      ...blocks.map(r => ({ start: +r.start_at, end: +r.end_at }))
    ],
    hours: hours.map(h => ({ weekday: h.weekday, start: h.start_time, end: h.end_time }))
  }
}
