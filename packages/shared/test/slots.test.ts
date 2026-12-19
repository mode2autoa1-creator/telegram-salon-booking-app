import { describe, expect, it } from 'vitest'
import { bookingSchema, calculateSlots, initialStatus, workingIntervals, type Schedule } from '../src'
const rule = { step: 30, noticeHours: 0, advanceDays: 4 }
const schedule = (zone = 'UTC', weekday = 1): Schedule => ({
  staff: { id: 'a', name: { en: 'Demo' }, priority: 2, timezone: zone }, dailyCount: {}, busy: [],
  hours: [{ weekday, start: '09:00', end: '10:00' }, { weekday, start: '11:00', end: '12:00' }],
  quote: { segments: [{ serviceId: 's', name: { en: 'Service' }, durationMin: 30, price: 1000 }], bufferMin: 10, priceTotal: 1000, depositRequired: 0, currency: 'UAH' }
})
const day = '2026-11-30'
const range = { from: day, to: day }
const now = Date.parse(day + 'T00:00:00Z')
const hours = (s: Schedule) => calculateSlots([s], range, rule, now).map(s => s.startAt.slice(11, 16))
describe('working intervals, absolute durations and half-open occupancy', () => {
  it('respects breaks and allows the final buffer after closing', () => {
    expect(hours(schedule())).toEqual(['09:00', '09:30', '11:00', '11:30'])
  })
  it('places the buffer only after the final segment and rejects overlap on either side', () => {
    const s = schedule()
    s.quote.segments.push({ ...s.quote.segments[0]!, durationMin: 30 })
    const at = (t: string) => Date.parse(day + 'T' + t + 'Z')
    s.busy = [{ start: at('10:05'), end: at('11:00') }]
    expect(hours(s)).toEqual(['11:00'])
    expect(calculateSlots([s], range, rule, now)[0]?.occupiedEnd).toBe(day + 'T12:10:00.000Z')
    s.busy = [{ start: at('10:10'), end: at('11:00') }]
    expect(hours(s)).toEqual(['09:00', '11:00'])
  })
  it('applies minimum notice and the inclusive local-date horizon', () => {
    const s = schedule()
    expect(calculateSlots([s], { from: day, to: '2026-12-07' }, { ...rule, noticeHours: 1, advanceDays: 0 },
      now + 8.5 * 3600000).map(v => v.startAt.slice(11, 16))).toEqual(['09:30', '11:00', '11:30'])
    expect(calculateSlots([s], { from: '2026-12-07', to: '2026-12-07' }, { ...rule, advanceDays: 7 }, now)).toHaveLength(4)
  })
  it('unions by instant, then ranks by active daily load and priority', () => {
    const a = schedule(), b = schedule()
    b.staff = { ...b.staff, id: 'b', priority: 1 }
    expect(calculateSlots([a, b], range, rule, now).map(v => v.staff.id)).toEqual(['b', 'b', 'b', 'b'])
    b.dailyCount[day] = 1
    a.busy = [{ start: now + 9 * 3600000, end: now + 10 * 3600000 }]
    expect(calculateSlots([a, b], range, rule, now).map(v => v.staff.id)).toEqual(['b', 'b', 'a', 'a'])
  })
})
describe.each([{ zone: 'Europe/Berlin', missing: 2 }, { zone: 'Europe/Kyiv', missing: 3 }])('DST in $zone', ({ zone, missing }) => {
  const starts = (date: string) => {
    const s = schedule(zone, 7)
    s.hours = [{ weekday: 7, start: '01:00', end: '05:00' }]
    return calculateSlots([s], { from: date, to: date }, rule, Date.parse(date + 'T00:00:00Z') - 86400000)
  }
  const local = (s: { startAt: string }) => new Intl.DateTimeFormat('en-GB', { timeZone: zone, hour: '2-digit', minute: '2-digit' }).format(new Date(s.startAt))
  it('omits the two spring gap candidates and keeps elapsed minutes', () => {
    const slots = starts('2026-03-29')
    expect(slots).toHaveLength(6)
    expect(slots.map(local)).not.toContain('0' + missing + ':00')
    expect(slots.every(s => Date.parse(s.endAt) - Date.parse(s.startAt) === 1800000)).toBe(true)
  })
  it('uses only the first occurrence of the repeated wall hour', () => {
    const slots = starts('2026-10-25')
    expect(slots).toHaveLength(8)
    expect(slots.filter(s => local(s) === '0' + missing + ':30').map(s => s.startAt)).toEqual(['2026-10-25T00:30:00.000Z'])
  })
})
it.each([[true, 0, 'confirmed'], [false, 0, 'pending'], [true, 100, 'held'], [false, 100, 'held']] as const)(
  'initial status auto=%s deposit=%s', (auto, deposit, status) => expect(initialStatus(auto, deposit)).toBe(status))
it('normalizes contacts, rejects missing consent or duplicate services, drops client prices', () => {
  const id = '00000000-0000-4000-8000-000000000001'
  const input = {
    staffId: 'any', serviceIds: [id], startAt: new Date(now).toISOString(), idempotency_key: id, name: ' Demo ',
    phone: '+1 (202) 555-0100', consent: true, language: 'en', timezone: 'UTC', priceTotal: 1
  }
  expect(bookingSchema.parse(input)).toMatchObject({ phone: '+12025550100', name: 'Demo' })
  expect(bookingSchema.parse(input)).not.toHaveProperty('priceTotal')
  expect(bookingSchema.safeParse({ ...input, consent: false }).success).toBe(false)
  expect(bookingSchema.safeParse({ ...input, serviceIds: [id, id] }).success).toBe(false)
})

it('reports actual working minutes across a DST gap and an overlap', () => {
  const template = [{ weekday: 7, start: '01:00', end: '05:00' }]
  for (const [date, minutes] of [['2026-03-29', 180], ['2026-10-25', 300]] as const) {
    const intervals = workingIntervals(template, { from: date, to: date }, 'Europe/Berlin')
    expect(intervals).toHaveLength(1)
    expect((intervals[0]!.end - intervals[0]!.start) / 60000).toBe(minutes)
  }
})
