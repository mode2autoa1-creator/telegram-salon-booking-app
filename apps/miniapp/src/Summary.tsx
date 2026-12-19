import { useTranslation } from 'react-i18next'
import type { Labels, Slot } from '@app/shared'
import { localZone } from './platform'

export function money(amount: number, currency: string, language: string) {
  const f = new Intl.NumberFormat(language, { style: 'currency', currency })
  return f.format(amount / 10 ** (f.resolvedOptions().maximumFractionDigits ?? 2))
}
export function Avatar({ name, large }: { name: string; large?: boolean }) {
  return <span className={'avatar' + (large ? ' lg' : '')} aria-hidden="true">{name.trim().slice(0, 1).toUpperCase()}</span>
}
export function Summary({ slot, label }: { slot: Slot; label: (names: Labels) => string }) {
  const { t, i18n } = useTranslation()
  const at = (zone: string, options: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat(i18n.language, { ...options, timeZone: zone }).format(new Date(slot.startAt))
  const zone = slot.staff.timezone
  const master = label(slot.staff.name)
  return <section className="summary"><div className="who"><Avatar name={master} large /><div><h2>{master}</h2><p>{t('masterRole')}</p></div></div>
    <div className="when"><p className="big">{at(zone, { weekday: 'long', day: 'numeric', month: 'long' })} · <span className="num">{at(zone, { hour: '2-digit', minute: '2-digit' })}</span></p>
      <p>{zone}</p>
      {localZone !== zone && <p>{t('local')} · {at(localZone, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })} ({localZone})</p>}</div>
    <ul className="timeline">{slot.segments.map((s, i) => <li key={i}><span>{label(s.name)}</span><span className="d num">{t('duration', { n: s.durationMin })}</span></li>)}
      <li className="buffer"><span>{t('buffer')}</span><span className="d num">{t('duration', { n: slot.bufferMin })}</span></li></ul>
    <p className="total"><b>{t('total')}</b><b className="num">{money(slot.priceTotal, slot.currency, i18n.language)}</b></p>
    {slot.depositRequired > 0 && <p className="deposit">{t('deposit')} · {money(slot.depositRequired, slot.currency, i18n.language)}</p>}
  </section>
}
