import type { Labels, Receipt } from '@app/shared'

const stamp = (iso: string) => new Date(iso).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '')
const esc = (s: string) => s.replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\n/g, '\\n')

/** Builds a minimal RFC 5545 calendar file (UTC times) for the booked visit. */
export function icsFor(receipt: Receipt, label: (names: Labels) => string, business: string): string {
  const services = receipt.segments.map(s => label(s.name)).join(' + ')
  return ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Beauty booking//EN', 'CALSCALE:GREGORIAN', 'BEGIN:VEVENT',
    `UID:${receipt.id}@booking`, `DTSTAMP:${stamp(new Date().toISOString())}`, `DTSTART:${stamp(receipt.startAt)}`, `DTEND:${stamp(receipt.endAt)}`,
    `SUMMARY:${esc(`${business}: ${services}`)}`, `DESCRIPTION:${esc(label(receipt.staff.name))}`, 'END:VEVENT', 'END:VCALENDAR'].join('\r\n')
}
export function downloadIcs(receipt: Receipt, label: (names: Labels) => string, business: string) {
  const url = URL.createObjectURL(new Blob([icsFor(receipt, label, business)], { type: 'text/calendar;charset=utf-8' }))
  const a = document.createElement('a')
  a.href = url; a.download = 'visit.ics'; document.body.append(a); a.click(); a.remove()
  setTimeout(() => URL.revokeObjectURL(url), 2000)
}
