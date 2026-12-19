import { DateTime } from 'luxon'
import type { Member, Quote, Slot } from './contracts'

export interface Schedule {
  staff: Member
  quote: Quote
  hours: { weekday: number; start: string; end: string }[]
  busy: { start: number; end: number }[]
  dailyCount: Record<string, number>
}
export interface Rules { step: number; noticeHours: number; advanceDays: number }
export interface Range { from: string; to: string }
const minutes = (clock: string) => Number(clock.slice(0, 2)) * 60 + Number(clock.slice(3, 5))

// A UTC calendar acts as a wall-clock ruler. Only real local times map to instants.
function instant(day: DateTime, minute: number, zone: string) {
  const wall = day.plus({ minutes: minute })
  const local = wall.setZone(zone, { keepLocalTime: true })
  if (!local.isValid || local.hour !== wall.hour || local.minute !== wall.minute || local.day !== wall.day) return undefined
  return Math.min(...local.getPossibleOffsets().map(dt => dt.toMillis()))
}
function atOrAfter(day: DateTime, minute: number, zone: string) {
  for (let m = minute; m <= 1440; m++) {
    const time = instant(day, m, zone)
    if (time !== undefined) return time
  }
  return undefined
}

/** Converts a local weekly template into actual working intervals, using the slot engine's DST rules. */
export function workingIntervals(hours: Schedule['hours'], range: Range, zone: string) {
  const intervals: Schedule['busy'] = []
  const last = DateTime.fromISO(range.to, { zone: 'utc' }).toMillis()
  for (let day = DateTime.fromISO(range.from, { zone: 'utc' }); day.toMillis() <= last; day = day.plus({ days: 1 })) {
    for (const hour of hours) {
      if (hour.weekday !== day.weekday) continue
      const start = atOrAfter(day, minutes(hour.start), zone)
      const end = atOrAfter(day, minutes(hour.end), zone)
      if (start !== undefined && end !== undefined && start < end) intervals.push({ start, end })
    }
  }
  return intervals
}
export function rangeForStaff(when: Range | Date, zone: string): Range {
  if (!(when instanceof Date)) return when
  const day = DateTime.fromJSDate(when, { zone }).toISODate()!
  return { from: day, to: day }
}

function compareLoad(a: { count: number; staff: Member }, b: { count: number; staff: Member }) {
  return a.count - b.count || a.staff.priority - b.staff.priority || a.staff.id.localeCompare(b.staff.id)
}

export function calculateSlots(schedules: Schedule[], when: Range | Date, rules: Rules, now: number): Slot[] {
  if (rules.step < 1) throw new RangeError('slot step must be positive')
  const selected = new Map<number, { slot: Slot; count: number }>()
  for (const { staff, quote, busy, hours, dailyCount } of schedules) {
    const range = rangeForStaff(when, staff.timezone)
    const duration = quote.segments.reduce((sum, s) => sum + s.durationMin, 0)
    const today = DateTime.fromMillis(now, { zone: staff.timezone }).toISODate()!
    const horizon = DateTime.fromISO(today, { zone: 'utc' }).plus({ days: rules.advanceDays }).toISODate()!
    const first = range.from > today ? range.from : today
    const last = range.to < horizon ? range.to : horizon
    for (let day = DateTime.fromISO(first, { zone: 'utc' }); day.toISODate()! <= last; day = day.plus({ days: 1 })) {
      const count = dailyCount[day.toISODate()!] ?? 0
      for (const h of hours.filter(h => h.weekday === day.weekday)) {
        const end = minutes(h.end)
        // If closing falls in a spring gap, close at the transition.
        const closing = atOrAfter(day, end, staff.timezone)
        if (closing === undefined) continue
        for (let m = minutes(h.start); m < end; m += rules.step) {
          const start = instant(day, m, staff.timezone)
          if (start === undefined || start < now + rules.noticeHours * 3600000) continue
          const finish = start + duration * 60000
          const occupied = finish + quote.bufferMin * 60000
          if (finish > closing || busy.some(b => b.start < occupied && start < b.end)) continue
          const prev = selected.get(start)
          if (prev && compareLoad({ count, staff }, { count: prev.count, staff: prev.slot.staff }) >= 0) continue
          selected.set(start, {
            count, slot: {
              ...quote, staff, startAt: new Date(start).toISOString(),
              endAt: new Date(finish).toISOString(), occupiedEnd: new Date(occupied).toISOString()
            }
          })
        }
      }
    }
  }
  return [...selected].sort(([a], [b]) => a - b).map(([, v]) => v.slot)
}
