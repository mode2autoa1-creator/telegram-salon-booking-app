import { z } from 'zod'
import { DateTime, IANAZone } from 'luxon'

const launchPattern = /^(staff|service|src|invite)_([A-Za-z0-9_-]+)$/
export type LaunchKind = 'staff' | 'service' | 'src' | 'invite'

export function parseStartParam(value?: string) {
  if (!value || value.length > 64) return null
  const match = launchPattern.exec(value)
  return match ? { kind: match[1] as LaunchKind, id: match[2]! } : null
}

const serviceIds = z.array(z.uuid()).min(1).max(20).refine(ids => new Set(ids).size === ids.length)
const staffId = z.union([z.literal('any'), z.uuid()])
export const staffQuery = z.object({ serviceIds: z.string().transform(s => s.split(',')).pipe(serviceIds) })
const day = z.iso.date()
export const slotsQuery = staffQuery.extend({ staffId, from: day, to: day })
  .refine(({ from, to }) => from <= to && Date.parse(to) - Date.parse(from) <= 31 * 86400000)
export const devLogin = z.object({ telegramId: z.number().int().positive().max(Number.MAX_SAFE_INTEGER) })
export const bookingSchema = z.object({
  serviceIds, staffId, startAt: z.iso.datetime({ offset: true }).refine(s => DateTime.fromISO(s).isValid),
  idempotency_key: z.uuid(), name: z.string().trim().min(1).max(100),
  phone: z.string().max(40).transform(s => s.replace(/[ ()-]/g, '')).pipe(z.string().regex(/^\+[1-9]\d{6,14}$/)),
  language: z.string().min(2).max(16), timezone: z.string().refine(s => IANAZone.isValidZone(s) || s === 'UTC'),
  consent: z.literal(true), comment: z.string().trim().max(500).optional(),
  // Older clients forward the launch parameter with bookings. Only source tags belong on the appointment.
  startParam: z.string().refine(value => parseStartParam(value) !== null)
    .transform(value => value.startsWith('src_') ? value : undefined).optional()
})
export type BookingInput = z.infer<typeof bookingSchema>
export type Labels = Record<string, string>
export interface Service {
  id: string; name: Labels; description: Labels; durationMin: number; bufferMin: number; price: number
}
export interface Member { id: string; name: Labels; timezone: string; priority: number }
export interface Catalog {
  services: Service[]
  business: {
    name: string; currency: string; timezone: string; languages: string[]; defaultLanguage: string; policyUrl: string | null
    description?: string; address?: string | null; mapUrl?: string | null; contacts?: string | null
  }
  maxAdvanceDays: number
}
export interface Segment { serviceId: string | null; name: Labels; durationMin: number; price: number }
export interface Quote { segments: Segment[]; bufferMin: number; priceTotal: number; depositRequired: number; currency: string }
export interface Slot extends Quote { staff: Member; startAt: string; endAt: string; occupiedEnd: string }
export type InitialStatus = 'confirmed' | 'pending' | 'held'
export interface Receipt extends Slot { id: string; status: InitialStatus; holdExpiresAt: string | null }
export function initialStatus(autoConfirm: boolean, deposit: number): InitialStatus {
  if (deposit > 0) return 'held'
  return autoConfirm ? 'confirmed' : 'pending'
}
