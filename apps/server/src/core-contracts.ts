import { DateTime } from 'luxon'
import { z } from 'zod'
import { bookingSchema, statuses } from '@app/shared'

export const idParams = z.object({ id: z.uuid() })
const instant = bookingSchema.shape.startAt
const reason = z.string().trim().min(1).max(500)
const expected = { expectedStatus: z.enum(statuses).optional() }
export const changeInput = z.object({ action: z.enum(['confirm', 'decline', 'complete', 'no_show', 'cancel']),
  reason: reason.optional(), ...expected }).refine(v => v.action !== 'decline' || !!v.reason)
export const cancelInput = z.object({ reason: reason.optional(), ...expected })
export const moveInput = z.object({ startAt: instant, ...expected })
export const blockInput = z.object({ staffId: z.uuid(), startAt: instant, endAt: instant, reason: reason.optional() })
  .refine(v => Date.parse(v.startAt) < Date.parse(v.endAt))
export const mineQuery = z.object({ scope: z.enum(['upcoming', 'past']).default('upcoming') })
export const civilDate = z.iso.date().refine(s => !s.startsWith('0000-'))
export function localDayBoundary(date: string, zone: string, exclusiveEnd = false) {
  const day = DateTime.fromISO(date, { zone: 'utc' }).plus({ days: exclusiveEnd ? 1 : 0 })
  return day.setZone(zone, { keepLocalTime: true }).startOf('day')
}
const boundary = z.union([z.iso.date(), instant])
export const scheduleQuery = z.object({ from: boundary, to: boundary, staffId: z.uuid().optional() })
  .refine(v => Date.parse(v.from) <= Date.parse(v.to))
const customSegment = z.object({ serviceId: z.null(), name: z.string().trim().min(1).max(150),
  durationMin: z.int().min(1).max(1440), price: z.int().min(0).max(100000000), bufferMin: z.int().min(0).max(1440) })
const segment = z.union([customSegment, z.object({ serviceId: z.uuid() })])
export const manualInput = z.object({
  staffId: z.uuid(), startAt: instant, name: bookingSchema.shape.name, phone: bookingSchema.shape.phone,
  username: z.string().trim().min(1).max(64).optional(),
  channel: z.enum(['instagram', 'phone', 'walk_in', 'other']), ignore_rules: z.boolean().default(false),
  serviceIds: bookingSchema.shape.serviceIds.optional(), segments: z.array(segment).min(1).max(20).optional()
}).refine(v => Boolean(v.serviceIds) !== Boolean(v.segments))
export type ManualInput = z.infer<typeof manualInput>
