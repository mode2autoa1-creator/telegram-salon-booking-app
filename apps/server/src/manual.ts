import type { Transaction } from 'kysely'
import { calculateSlots, type Quote, type Segment, type Member } from '@app/shared'
import { configuration, labels, offerings, scheduleFor } from './availability'
import { ApiError, checkStaff, lockStaff, type Principal } from './access'
import { manualClient } from './clients'
import type { ManualInput } from './core-contracts'
import type { DB } from './database'
import type { Database } from './db'
import { queueStaffEvent, recordEvent, reminders } from './events'

type Config = Awaited<ReturnType<typeof configuration>>
export async function chooseTime(tx: Transaction<DB>, staff: Member, quote: Quote, start: Date, now: Date,
  settings: Config['settings'], ignoreRules = false, excludeId?: string) {
  const schedule = await scheduleFor(tx, staff, quote, start, excludeId)
  const rules = { step: settings.slot_step_min, noticeHours: ignoreRules ? 0 : settings.min_notice_hours,
    advanceDays: ignoreRules ? Math.max(0, Math.ceil((+start - +now) / 86400000) + 2) : settings.max_advance_days }
  const slots = calculateSlots([schedule], start, rules, +now)
  const slot = slots.find(s => s.startAt === start.toISOString())
  if (!slot) throw new ApiError(409, 'slot_taken', { slots })
  return slot
}
async function manualQuote(db: Database, input: ManualInput, business: Config['business']): Promise<Quote> {
  const requested = input.segments ?? input.serviceIds!.map(serviceId => ({ serviceId }))
  const ids = [...new Set(requested.flatMap(s => s.serviceId ? [s.serviceId] : []))]
  const [catalog] = ids.length ? await offerings(db, ids, input.staffId) : []
  if (ids.length && !catalog) throw new ApiError(400, 'invalid_service')
  const segments: Segment[] = []
  let bufferMin = 0
  for (const item of requested) {
    if (item.serviceId === null && 'name' in item) {
      segments.push({ serviceId: null, name: { [business.default_language]: item.name }, durationMin: item.durationMin, price: item.price })
      bufferMin = item.bufferMin
    } else {
      const found = catalog!.segments.find(s => s.serviceId === item.serviceId)!
      segments.push(found)
      bufferMin = found.bufferMin
    }
  }
  return { segments, bufferMin, priceTotal: segments.reduce((sum, s) => sum + s.price, 0), currency: business.currency, depositRequired: 0 }
}
export async function manualBooking(db: Database, user: Principal, input: ManualInput, now: Date) {
  checkStaff(user, input.staffId)
  return db.transaction().execute(async tx => {
    const { business, settings } = await configuration(tx)
    const client = await manualClient(tx, { name: input.name, phone: input.phone, language: business.default_language,
      timezone: business.timezone }, input.username)
    const member = await lockStaff(tx, input.staffId)
    if (!member.is_active) throw new ApiError(409, 'staff_inactive')
    const staff = { id: member.id, name: labels.parse(member.name), priority: member.priority, timezone: member.timezone }
    const quote = await manualQuote(tx, input, business)
    const start = new Date(input.startAt)
    const slot = await chooseTime(tx, staff, quote, start, now, settings, input.ignore_rules)
    const { id } = await tx.insertInto('appointment').values({
      staff_id: staff.id, client_id: client.id, start_at: start, end_at: slot.endAt, occupied_end: slot.occupiedEnd,
      buffer_min: quote.bufferMin, price_total: quote.priceTotal, currency: quote.currency, source: 'manual',
      channel: input.channel, status: 'confirmed', payment_status: 'none', created_at: now, updated_at: now, status_changed_at: now
    }).returning('id').executeTakeFirstOrThrow()
    await tx.insertInto('appointment_service').values(quote.segments.map((s, position) => ({
      appointment_id: id, service_id: s.serviceId, name_snapshot: s.name, duration_snapshot: s.durationMin, price_snapshot: s.price, position
    }))).execute()
    await reminders(tx, id, start, settings.reminder_offsets_min, now)
    await recordEvent(tx, id, 'manual', user, { to: 'confirmed', channel: input.channel, ignore_rules: input.ignore_rules }, now)
    if (member.telegram_id !== String(user.telegramId)) await queueStaffEvent(tx, id, 'manual', now)
    return { receipt: { ...slot, id, status: 'confirmed' as const, holdExpiresAt: null }, language: business.default_language }
  })
}
