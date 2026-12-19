import { useMemo } from 'react'
import { useTranslation } from 'react-i18next'
import { DateTime } from 'luxon'
import { CalendarX, Moon, Sun, Sunrise, TriangleAlert } from 'lucide-react'
import type { Slot } from '@app/shared'
import { haptic } from './platform'

const slotDay = (s: Slot) => DateTime.fromISO(s.startAt, { zone: s.staff.timezone }).toISODate()!
const slotHour = (s: Slot) => DateTime.fromISO(s.startAt, { zone: s.staff.timezone }).hour

/** Day strip plus time chips grouped by part of the day. Used for rescheduling. */
export function DayTimes({ slots, loading, failed, retry, zone, horizon, date, onDate, onPick }: {
  slots: Slot[] | undefined; loading: boolean; failed: boolean; retry: () => void; zone: string; horizon: number
  date: string; onDate: (d: string) => void; onPick: (s: Slot) => void
}) {
  const { t, i18n } = useTranslation()
  const today = DateTime.now().setZone(zone).startOf('day')
  const byDay = useMemo(() => {
    const map = new Map<string, Slot[]>()
    for (const s of slots ?? []) { const d = slotDay(s); map.set(d, [...(map.get(d) ?? []), s]) }
    for (const list of map.values()) list.sort((a, b) => a.startAt.localeCompare(b.startAt))
    return map
  }, [slots])
  const day = date && byDay.has(date) ? date : [...byDay.keys()].sort()[0] ?? today.toISODate()!
  const list = byDay.get(day) ?? []
  const fmt = (d: DateTime, o: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat(i18n.language, { ...o, timeZone: zone }).format(d.toJSDate())
  const parts = [
    { id: 'morning', Icon: Sunrise, items: list.filter(s => slotHour(s) < 12) },
    { id: 'afternoon', Icon: Sun, items: list.filter(s => slotHour(s) >= 12 && slotHour(s) < 17) },
    { id: 'evening', Icon: Moon, items: list.filter(s => slotHour(s) >= 17) }
  ]
  return <>
    <div className="label">{t('date')}<small>{zone}</small></div>
    <div className="strip" role="group" aria-label={t('date')}>{Array.from({ length: horizon + 1 }, (_, i) => today.plus({ days: i })).map(d => {
      const iso = d.toISODate()!, has = byDay.has(iso)
      return <button type="button" className="day" key={iso} disabled={!!slots && !has} aria-pressed={day === iso} onClick={() => { haptic.select(); onDate(iso) }}
        aria-label={fmt(d, { weekday: 'long', day: 'numeric', month: 'long' })}>
        <small>{fmt(d, { weekday: 'short' })}</small><b className="num">{d.day}</b><span className="dot" /></button>
    })}</div>
    {loading && <div className="times" role="status" aria-busy="true">{Array.from({ length: 8 }, (_, i) => <div key={i} className="skeleton t" />)}</div>}
    {failed && <div role="alert" className="alert err"><TriangleAlert size={20} /><span>{t('error')}</span><button type="button" onClick={retry}>{t('retry')}</button></div>}
    {slots && !list.length && <div className="empty"><span className="tile" aria-hidden="true"><CalendarX size={26} /></span><p>{t('emptySlots')}</p></div>}
    {parts.filter(p => p.items.length).map(({ id, Icon, items }) => <div key={id}>
      <div className="part"><Icon size={15} />{t(id)}</div>
      <div className="times">{items.map(s => <button type="button" className="time" key={s.staff.id + s.startAt} onClick={() => onPick(s)}>
        {new Intl.DateTimeFormat(i18n.language, { hour: '2-digit', minute: '2-digit', timeZone: s.staff.timezone }).format(new Date(s.startAt))}</button>)}</div></div>)}
  </>
}
