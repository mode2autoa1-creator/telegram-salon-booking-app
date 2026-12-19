import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { DateTime } from 'luxon'
import { Briefcase, CalendarDays, CalendarPlus, CalendarX, Check, ChevronLeft, Clock, Eye, Flower2, Hand, Moon, Scissors, Sparkles, Sun, Sunrise, TriangleAlert, Users, WifiOff } from 'lucide-react'
import type { BookingInput, Catalog, Labels, Member, Receipt, Slot } from '@app/shared'
import { api, ApiError, authError, authInfo } from './api'
import { canUse, haptic, localZone, mock, nativeButtons, telegram } from './platform'
import { useBackButton, useMainButton } from './native'
import { downloadIcs } from './ics'
import { Avatar, Summary, money } from './Summary'
import { Mine } from './Mine'
import { Team, type Me } from './Team'

const serviceIcons = [Hand, Sparkles, Eye, Flower2, Scissors]
const slotHour = (s: Slot) => DateTime.fromISO(s.startAt, { zone: s.staff.timezone }).hour
const slotDay = (s: Slot) => DateTime.fromISO(s.startAt, { zone: s.staff.timezone }).toISODate()!

function Skeletons({ n, kind }: { n: number; kind: 'card' | 't' }) {
  return <div className={kind === 'card' ? 'cards' : 'times'} role="status" aria-busy="true">{Array.from({ length: n }, (_, i) => <div key={i} className={'skeleton ' + kind} />)}</div>
}
function Problem({ retry }: { retry: () => void }) {
  const { t } = useTranslation()
  return <div role="alert" className="alert err"><TriangleAlert size={20} /><span>{t('error')}</span><button type="button" onClick={retry}>{t('retry')}</button></div>
}
function useOnline() {
  const [online, setOnline] = useState(navigator.onLine)
  useEffect(() => {
    const up = () => setOnline(true), down = () => setOnline(false)
    window.addEventListener('online', up); window.addEventListener('offline', down)
    return () => { window.removeEventListener('online', up); window.removeEventListener('offline', down) }
  }, [])
  return online
}

export function App() {
  const { t, i18n } = useTranslation()
  const cache = useQueryClient()
  const online = useOnline()
  const [step, setStep] = useState(0)
  const [view, setView] = useState<'book' | 'mine' | 'team'>('book')
  const [ids, setIds] = useState<string[]>([])
  const [staffId, setStaff] = useState('any')
  const [date, setDate] = useState('')
  const [slot, setSlot] = useState<Slot>()
  const [key, setKey] = useState('')
  const [receipt, setReceipt] = useState<Receipt>()
  const [notice, setNotice] = useState('')
  const [name, setName] = useState(telegram?.initDataUnsafe.user?.first_name ?? '')
  const [phone, setPhone] = useState('')
  const [comment, setComment] = useState('')
  const [consent, setConsent] = useState(false)
  const lang = i18n.resolvedLanguage ?? 'uk'

  const catalog = useQuery({ queryKey: ['catalog'], queryFn: () => api<Catalog>('/services'), enabled: canUse })
  const business = catalog.data?.business
  const me = useQuery({ queryKey: ['me'], queryFn: () => api<Me>('/me'), enabled: canUse, staleTime: 60000 })
  const isTeam = me.data?.role === 'staff' || me.data?.role === 'owner'
  const prefStaff = useRef<string | undefined>(undefined)
  const launched = useRef(false)
  // Apply what the server learned at login: preferred language, deep-link target (service_/staff_), invite welcome.
  useEffect(() => {
    if (!me.data || !catalog.data || launched.current) return
    launched.current = true
    const pref = authInfo?.user?.preferredLanguage
    if (pref && !localStorage.getItem('language') && catalog.data.business.languages.includes(pref)) void i18n.changeLanguage(pref)
    if (new URLSearchParams(window.location.search).get('view') === 'mine') setView('mine')
    const l = authInfo?.launch
    if (l?.kind === 'staff') prefStaff.current = l.id
    if (l?.kind === 'service' && catalog.data.services.some(s => s.id === l.id)) { setIds([l.id]); setStep(1) }
    if (telegram?.initDataUnsafe.start_param?.startsWith('invite_') && me.data.role === 'staff') setNotice('welcomeStaff')
  }, [me.data, catalog.data, i18n])
  const label = (names: Labels) => names[lang] ?? names[business?.defaultLanguage ?? 'uk'] ?? Object.values(names)[0] ?? ''

  const staff = useQuery({
    queryKey: ['staff', ids], queryFn: () => api<{ staff: Member[] }>('/staff?' + new URLSearchParams({ serviceIds: ids.join(',') })),
    enabled: step === 1 && ids.length > 0
  })
  useEffect(() => {
    const id = prefStaff.current
    if (id && staff.data?.staff.some(m => m.id === id)) { setStaff(id); prefStaff.current = undefined }
  }, [staff.data])
  const zone = staff.data?.staff.find(m => m.id === staffId)?.timezone ?? business?.timezone ?? localZone
  const today = DateTime.now().setZone(zone).startOf('day')
  const horizon = Math.min(catalog.data?.maxAdvanceDays ?? 30, 28)
  const from = today.toISODate()!
  const slotsKey = ['slots', ids, staffId, from]
  const slots = useQuery({
    queryKey: slotsKey, enabled: step === 1 && !!staff.data?.staff.length,
    queryFn: () => api<{ slots: Slot[] }>('/slots?' + new URLSearchParams({ serviceIds: ids.join(','), staffId, from, to: today.plus({ days: horizon }).toISODate()! }))
  })
  const byDay = useMemo(() => {
    const map = new Map<string, Slot[]>()
    for (const s of slots.data?.slots ?? []) { const d = slotDay(s); map.set(d, [...(map.get(d) ?? []), s]) }
    for (const list of map.values()) list.sort((a, b) => a.startAt.localeCompare(b.startAt))
    return map
  }, [slots.data])
  const firstFree = [...byDay.keys()].sort()[0]
  const day = date && byDay.has(date) ? date : firstFree ?? from
  const daySlots = byDay.get(day) ?? []

  const booking = useMutation({
    mutationFn: (input: BookingInput) => api<Receipt>('/appointments', input),
    onSuccess: r => { haptic.ok(); setReceipt(r); setNotice(''); setStep(3); window.scrollTo({ top: 0 }); void cache.invalidateQueries({ queryKey: ['slots'] }) },
    onError: e => {
      haptic.warn()
      if (e instanceof ApiError && e.code === 'slot_taken') {
        cache.setQueryData(slotsKey, { slots: e.slots })
        void cache.invalidateQueries({ queryKey: ['slots'] })
        setSlot(undefined); setStep(1); setNotice('taken')
      } else setNotice(e instanceof ApiError && e.code === 'invalid_request' ? 'invalid' : 'submitError')
    }
  })
  const choose = (s: Slot) => { haptic.select(); setSlot(s); setKey(crypto.randomUUID()); go(2) }
  const go = (n: number) => { setNotice(''); setStep(n); window.scrollTo({ top: 0 }) }
  const submit = (event?: FormEvent) => {
    event?.preventDefault()
    if (!slot || !consent || !name.trim() || !phone.trim() || booking.isPending) return
    setNotice('')
    booking.mutate({
      staffId, serviceIds: ids, startAt: slot.startAt, idempotency_key: key, language: lang,
      timezone: localZone, name, phone, consent, comment, startParam: telegram?.initDataUnsafe.start_param
    })
  }
  const restart = () => { setStep(0); setIds([]); setStaff('any'); setDate(''); setSlot(undefined); setReceipt(undefined); setConsent(false); setComment(''); setNotice('') }
  const toggle = (id: string) => { haptic.tap(); setIds(prev => prev.includes(id) ? prev.filter(x => x !== id) : [...prev, id]); setStaff('any'); setDate('') }

  const picked = catalog.data?.services.filter(s => ids.includes(s.id)) ?? []
  const pickedMin = picked.reduce((n, s) => n + s.durationMin, 0)
  const pickedPrice = picked.reduce((n, s) => n + s.price, 0)
  const fmt = (n: number) => money(n, business?.currency ?? 'UAH', i18n.language)
  const dayFmt = (d: DateTime, o: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat(i18n.language, { ...o, timeZone: zone }).format(d.toJSDate())
  const timeFmt = (s: Slot) => new Intl.DateTimeFormat(i18n.language, { hour: '2-digit', minute: '2-digit', timeZone: s.staff.timezone }).format(new Date(s.startAt))
  const parts = [
    { id: 'morning', Icon: Sunrise, list: daySlots.filter(s => slotHour(s) < 12) },
    { id: 'afternoon', Icon: Sun, list: daySlots.filter(s => slotHour(s) >= 12 && slotHour(s) < 17) },
    { id: 'evening', Icon: Moon, list: daySlots.filter(s => slotHour(s) >= 17) }
  ]
  const stepTitle = ['select', 'choose', 'review', 'success'][step]!
  const canBook = !!slot && consent && !!name.trim() && !!phone.trim() && !booking.isPending
  useMainButton({
    visible: view === 'book' && (step === 0 || step === 2), loading: booking.isPending, disabled: step === 0 ? !ids.length : !canBook,
    text: step === 0 ? t('continue') + (ids.length ? ' · ' + fmt(pickedPrice) : '') : t(booking.isPending ? 'sending' : 'book') + (slot ? ' · ' + money(slot.priceTotal, slot.currency, i18n.language) : ''),
    onClick: step === 0 ? () => go(1) : () => submit()
  })
  useBackButton(view !== 'book' || (step > 0 && step < 3), () => (view !== 'book' ? setView('book') : go(step - 1)))
  const bookAgain = (serviceIds: string[]) => { setIds(serviceIds); setStaff('any'); setDate(''); setView('book'); setStep(1); setNotice(''); window.scrollTo({ top: 0 }) }

  return <>
    {!online && <div className="offline" role="status"><WifiOff size={13} style={{ verticalAlign: '-2px', marginRight: 6 }} />{t('offline')}</div>}
    <main key={step}>
      <header className="top">
        {(view !== 'book' || (step > 0 && step < 3)) && !nativeButtons ? <button type="button" className="iconbtn" aria-label={t('back')} onClick={() => (view !== 'book' ? setView('book') : go(step - 1))}><ChevronLeft size={22} /></button>
          : <span className="logo" aria-hidden="true"><Sparkles size={18} /></span>}
        <span className="brand"><span className="name"><b>{business?.name ?? 'Demo Beauty Studio'}</b><i>{t('demo')}</i></span></span>
        {view === 'book' && (step === 0 || step === 3) && isTeam && <button type="button" className="iconbtn" aria-label={t('team')} onClick={() => { setView('team'); window.scrollTo({ top: 0 }) }}><Briefcase size={20} /></button>}
        {view === 'book' && (step === 0 || step === 3) && <button type="button" className="iconbtn" aria-label={t('mine')} onClick={() => { setView('mine'); window.scrollTo({ top: 0 }) }}><CalendarDays size={20} /></button>}
        <div className="lang" role="group" aria-label={t('language')}>
          {(business?.languages ?? ['uk', 'en']).map(l => <button key={l} type="button" aria-pressed={lang === l} onClick={() => void i18n.changeLanguage(l)}>{l.toUpperCase()}</button>)}
        </div>
      </header>

      {view === 'team' && me.data ? <Team me={me.data} label={label} zone={business?.timezone ?? localZone} horizon={horizon} currency={business?.currency ?? 'UAH'} langs={business?.languages ?? ['uk', 'en']} />
        : view === 'mine' ? <Mine label={label} horizon={horizon} onBookAgain={bookAgain} /> : <>
      {step < 3 && <><div className="progress" aria-hidden="true">{[0, 1, 2].map(i => <i key={i} className={step >= i ? 'on' : ''} />)}</div>
        <div className="stepline"><span>{t('stepOf', { n: step + 1 })}</span><span>{t(['services', 'time', 'confirm'][step]!)}</span></div></>}

      {step === 0 && <section className="hero"><Sparkles className="spark" size={120} aria-hidden="true" /><span className="pill">{t('demo')}</span>
        <h2>{business?.name ?? 'Demo Beauty Studio'}</h2><p>{t('tagline')}</p></section>}
      {step < 3 && <h1>{t(stepTitle)}</h1>}
      {notice && <div role="alert" className={'alert' + (notice === 'taken' ? '' : notice === 'welcomeStaff' ? ' okay' : ' err')}><TriangleAlert size={20} /><span>{t(notice)}</span></div>}

      {!canUse ? <p className="empty">{t('unavailable')}</p> : step === 0 ? <>
        {catalog.isPending && <Skeletons n={3} kind="card" />}
        {catalog.isError && (authError?.startsWith('invite_') || authError === 'staff_already_linked'
          ? <div role="alert" className="alert err"><TriangleAlert size={20} /><span>{t('inviteBad')}</span></div>
          : <Problem retry={() => void catalog.refetch()} />)}
        {catalog.data && (catalog.data.services.length ? <div className="cards">{catalog.data.services.map((s, i) => {
          const Icon = serviceIcons[i % serviceIcons.length]!
          return <button type="button" className="service" aria-pressed={ids.includes(s.id)} key={s.id} onClick={() => toggle(s.id)} style={{ animationDelay: i * 50 + 'ms' }}>
            <span className="tile" aria-hidden="true"><Icon size={24} /></span>
            <span><strong>{label(s.name)}</strong><p>{label(s.description)}</p>
              <span className="meta"><span className="chip num"><Clock size={12} />{t('duration', { n: s.durationMin })}</span><span className="chip price num">{fmt(s.price)}</span></span></span>
            <span className="check" aria-hidden="true"><Check size={16} strokeWidth={3} /></span></button>
        })}</div> : <p className="empty">{t('emptyServices')}</p>)}
        {!nativeButtons && <div className="bar"><div>
          <span className="info">{ids.length ? <><b className="num">{fmt(pickedPrice)}</b>{t('selected', { n: ids.length })} · {t('duration', { n: pickedMin })}</> : t('selectHint')}</span>
          <button type="button" className="primary" disabled={!ids.length} onClick={() => go(1)}>{t('continue')}</button></div></div>}</>

      : step === 1 ? <>
        {staff.isPending && <Skeletons n={4} kind="t" />}
        {staff.isError && <Problem retry={() => void staff.refetch()} />}
        {staff.data && (staff.data.staff.length ? <>
          <div className="label">{t('master')}</div>
          <div className="strip" role="group" aria-label={t('master')}>
            <button type="button" className="staff" aria-pressed={staffId === 'any'} onClick={() => { haptic.select(); setStaff('any'); setDate('') }}>
              <span className="avatar any" aria-hidden="true"><Users size={16} /></span>{t('any')}</button>
            {staff.data.staff.map(m => <button type="button" className="staff" key={m.id} aria-pressed={staffId === m.id} onClick={() => { haptic.select(); setStaff(m.id); setDate('') }}>
              <Avatar name={label(m.name)} />{label(m.name)}</button>)}
          </div>
          <div className="label">{t('date')}<small>{zone}</small></div>
          <div className="strip" role="group" aria-label={t('date')}>{Array.from({ length: horizon + 1 }, (_, i) => today.plus({ days: i })).map(d => {
            const iso = d.toISODate()!, has = byDay.has(iso)
            return <button type="button" className="day" key={iso} disabled={slots.isSuccess && !has} aria-pressed={day === iso} onClick={() => { haptic.select(); setDate(iso) }}
              aria-label={dayFmt(d, { weekday: 'long', day: 'numeric', month: 'long' })}>
              <small>{dayFmt(d, { weekday: 'short' })}</small><b className="num">{d.day}</b><span className="dot" /></button>
          })}</div>
          {slots.isPending && <Skeletons n={8} kind="t" />}
          {slots.isError && <Problem retry={() => void slots.refetch()} />}
          {slots.isSuccess && !daySlots.length && <div className="empty"><span className="tile" aria-hidden="true"><CalendarX size={26} /></span><p>{t('emptySlots')}</p></div>}
          {parts.filter(p => p.list.length).map(({ id, Icon, list }) => <div key={id}>
            <div className="part"><Icon size={15} />{t(id)}</div>
            <div className="times">{list.map(s => <button type="button" className="time" key={s.staff.id + s.startAt} onClick={() => choose(s)}>{timeFmt(s)}</button>)}</div></div>)}
        </> : <div className="empty"><span className="tile" aria-hidden="true"><CalendarX size={26} /></span><p>{t('emptyStaff')}</p></div>)}</>

      : step === 2 && slot ? <>
        <Summary slot={slot} label={label} />
        <form onSubmit={submit}><fieldset disabled={booking.isPending}>
          <label className="field"><span>{t('name')}</span><input type="text" required maxLength={100} autoComplete="given-name" value={name} onChange={e => setName(e.target.value)} /></label>
          <label className="field"><span>{t('phone')}</span><input type="tel" required placeholder="+380…" maxLength={40} autoComplete="tel" inputMode="tel" value={phone} onChange={e => setPhone(e.target.value)} /></label>
          <label className="field"><span>{t('comment')}</span><textarea maxLength={500} value={comment} onChange={e => setComment(e.target.value)} /></label>
          <label className="consent"><input required type="checkbox" checked={consent} onChange={e => setConsent(e.target.checked)} /><span className="box" aria-hidden="true"><Check size={16} strokeWidth={3} /></span>
            <span>{t('consent')}{business?.policyUrl && <> · <a href={business.policyUrl}>{t('policy')}</a></>}</span></label>
        </fieldset>
          {!nativeButtons && <div className="bar"><div>
            <span className="info"><b className="num">{money(slot.priceTotal, slot.currency, i18n.language)}</b>{t('duration', { n: slot.segments.reduce((n, s) => n + s.durationMin, 0) })}</span>
            <button className="primary" disabled={!consent || !name.trim() || !phone.trim() || booking.isPending}>{t(booking.isPending ? 'sending' : 'book')}</button></div></div>}
        </form></>

      : receipt && <><div className="success"><div className="ring"><Check size={40} strokeWidth={3} /></div><h1>{t('success')}</h1>
        <span className={'status ' + receipt.status}>{t(receipt.status)}</span></div>
        <Summary slot={receipt} label={label} />
        <div className="actions"><button type="button" className="primary wide" onClick={() => downloadIcs(receipt, label, business?.name ?? 'Booking')}><CalendarPlus size={18} />{t('addToCalendar')}</button>
          <button type="button" className="secondary" onClick={restart}>{t('again')}</button></div>
        <p className="reference">{t('ref')} · {receipt.id}</p></>}
      </>}
    </main></>
}
