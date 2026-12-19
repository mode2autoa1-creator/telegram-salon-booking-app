import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { DateTime } from 'luxon'
import { AlertCircle, Camera, Check, ChevronLeft, ChevronRight, Clock, Ellipsis, Footprints, MessageCircle, Phone, Smartphone, TriangleAlert, X } from 'lucide-react'
import type { Labels, Slot } from '@app/shared'
import { api, ApiError } from './api'
import { haptic } from './platform'
import { Avatar, money } from './Summary'
import { DayTimes } from './Times'
import { Manual } from './Manual'
import { Clients, ServicesAdmin, SettingsAdmin, StaffAdmin, StatsView } from './Admin'
import type { AppointmentView } from './Mine'

export const channelIcons = { instagram: Camera, phone: Phone, walk_in: Footprints, miniapp: Smartphone, other: Ellipsis } as const
type Channel = keyof typeof channelIcons
export interface Me { role: 'client' | 'staff' | 'owner'; staffId: string | null }

/** Master and owner cabinet: schedule (day or week), booking card with actions, manual bookings. */
export function Team({ me, label, zone, horizon, currency, langs }: { me: Me; label: (n: Labels) => string; zone: string; horizon: number; currency: string; langs: string[] }) {
  const { t, i18n } = useTranslation()
  const [tab, setTab] = useState<'schedule' | 'new' | 'clients' | 'stats' | 'manage'>('schedule')
  const [manage, setManage] = useState<'services' | 'staff' | 'settings'>(me.role === 'owner' ? 'services' : 'staff')
  const [day, setDay] = useState(() => DateTime.now().setZone(zone).toISODate()!)
  const [range, setRange] = useState<'day' | 'week'>('day')
  const [filter, setFilter] = useState('all')
  const [open, setOpen] = useState<AppointmentView>()
  const [toast, setToast] = useState('')
  const start = range === 'week' ? DateTime.fromISO(day, { zone }).startOf('week') : DateTime.fromISO(day, { zone })
  const end = range === 'week' ? start.plus({ days: 6 }) : start
  const from = start.toISODate()!, to = end.toISODate()!
  const list = useQuery({
    queryKey: ['schedule', from, to, filter], refetchInterval: 30000,
    queryFn: () => api<{ appointments: AppointmentView[] }>('/schedule?' + new URLSearchParams({ from, to, ...(filter !== 'all' ? { staffId: filter } : {}) }))
  })
  const staffNames = new Map<string, Labels>()
  for (const v of list.data?.appointments ?? []) staffNames.set(v.staff.id, v.staff.name)
  const shift = (n: number) => { haptic.select(); setDay(DateTime.fromISO(day, { zone }).plus({ days: n * (range === 'week' ? 7 : 1) }).toISODate()!) }
  const fmt = (d: DateTime, o: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat(i18n.language, { ...o, timeZone: zone }).format(d.toJSDate())
  const heading = range === 'day' ? fmt(start, { weekday: 'long', day: 'numeric', month: 'long' }) : fmt(start, { day: 'numeric', month: 'short' }) + ' – ' + fmt(end, { day: 'numeric', month: 'short' })
  const byDay = new Map<string, AppointmentView[]>()
  for (const v of list.data?.appointments ?? []) {
    const d = DateTime.fromISO(v.startAt, { zone }).toISODate()!
    byDay.set(d, [...(byDay.get(d) ?? []), v])
  }
  const time = (v: AppointmentView, iso: string) => new Intl.DateTimeFormat(i18n.language, { hour: '2-digit', minute: '2-digit', timeZone: v.staff.timezone }).format(new Date(iso))
  const live = (v: AppointmentView) => ['held', 'pending', 'confirmed'].includes(v.status)

  return <>
    <h1>{t('team')}</h1>
    <div className="chips tabs" role="tablist">{(['schedule', 'new', 'clients', 'stats', 'manage'] as const).map(s => <button key={s} type="button" role="tab" aria-selected={tab === s} aria-pressed={tab === s}
      onClick={() => { setTab(s); setToast('') }}>{t('tab_' + s)}</button>)}</div>
    {toast && <div role="status" className="alert okay"><Check size={20} /><span>{toast}</span></div>}

    {tab === 'clients' ? <Clients /> : tab === 'stats' ? <StatsView me={me} label={label} zone={zone} />
      : tab === 'manage' ? <>
        <div className="seg" role="tablist" style={{ gridTemplateColumns: me.role === 'owner' ? 'repeat(3,1fr)' : '1fr' }}>{(me.role === 'owner' ? ['services', 'staff', 'settings'] as const : ['staff'] as const).map(s => <button key={s} type="button" role="tab" aria-selected={manage === s}
          onClick={() => setManage(s)}>{t('manage_' + s)}</button>)}</div>
        {manage === 'services' && me.role === 'owner' ? <ServicesAdmin label={label} currency={currency} langs={langs} /> : manage === 'settings' && me.role === 'owner' ? <SettingsAdmin /> : <StaffAdmin me={me} label={label} />}</>
      : tab === 'new' ? <Manual me={me} label={label} zone={zone} horizon={horizon} currency={currency}
      onDone={(date, msg) => { setDay(date); setRange('day'); setTab('schedule'); setToast(msg); window.scrollTo({ top: 0 }) }} /> : <>
      <div className="daynav">
        <button type="button" className="iconbtn" aria-label={t('prev')} onClick={() => shift(-1)}><ChevronLeft size={20} /></button>
        <button type="button" className="today" onClick={() => setDay(DateTime.now().setZone(zone).toISODate()!)}><b>{heading}</b><small>{DateTime.now().setZone(zone).toISODate() === day && range === 'day' ? t('today') : t('goToday')}</small></button>
        <button type="button" className="iconbtn" aria-label={t('next')} onClick={() => shift(1)}><ChevronRight size={20} /></button>
      </div>
      <div className="chips">
        {(['day', 'week'] as const).map(r => <button key={r} type="button" aria-pressed={range === r} onClick={() => setRange(r)}>{t(r)}</button>)}
        {me.role === 'owner' && <><span className="vr" aria-hidden="true" />
          <button type="button" aria-pressed={filter === 'all'} onClick={() => setFilter('all')}>{t('allStaff')}</button>
          {[...staffNames].map(([id, n]) => <button key={id} type="button" aria-pressed={filter === id} onClick={() => setFilter(id)}>{label(n)}</button>)}</>}
      </div>
      {list.isPending && <div className="cards" role="status" aria-busy="true"><div className="skeleton card" /><div className="skeleton card" /></div>}
      {list.isError && <div role="alert" className="alert err"><TriangleAlert size={20} /><span>{t('error')}</span><button type="button" onClick={() => void list.refetch()}>{t('retry')}</button></div>}
      {list.data && !list.data.appointments.length && <div className="empty"><span className="tile" aria-hidden="true"><Clock size={26} /></span><p>{t('noVisits')}</p></div>}
      {[...byDay].sort(([a], [b]) => a.localeCompare(b)).map(([d, items]) => <section key={d}>
        {range === 'week' && <div className="part">{fmt(DateTime.fromISO(d, { zone }), { weekday: 'long', day: 'numeric', month: 'long' })}</div>}
        <div className="cards">{items.map(v => { const Icon = channelIcons[(v.channel as Channel) in channelIcons ? (v.channel as Channel) : 'other']
          return <button type="button" key={v.id} className="rowcard" data-status={v.status} onClick={() => setOpen(v)}>
            <span className="t num"><b>{time(v, v.startAt)}</b><small>{time(v, v.endAt)}</small></span>
            <span className="body"><strong>{v.client?.name ?? '—'}</strong><span>{v.segments.map(s => label(s.name)).join(' + ')}</span>
              <span className="meta"><span className={'status ' + v.status}>{t(v.status)}</span><span className="chip"><Icon size={12} />{t('channel_' + (v.channel ?? 'other'))}</span>
                {me.role === 'owner' && <span className="chip">{label(v.staff.name)}</span>}</span></span>
            {live(v) && v.client && v.client.noShowCount > 0 && <span className="flag" title={t('noShows')}><AlertCircle size={14} />{v.client.noShowCount}</span>}
          </button> })}</div></section>)}
    </>}
    {open && <Sheet v={open} label={label} zone={zone} horizon={horizon} onClose={() => setOpen(undefined)} onDone={msg => { setOpen(undefined); setToast(msg) }} />}
  </>
}

function Sheet({ v, label, zone, horizon, onClose, onDone }: { v: AppointmentView; label: (n: Labels) => string; zone: string; horizon: number; onClose: () => void; onDone: (m: string) => void }) {
  const { t, i18n } = useTranslation()
  const cache = useQueryClient()
  const [asking, setAsking] = useState<'decline' | 'cancel' | 'move' | undefined>()
  const [reason, setReason] = useState('')
  const [date, setDate] = useState('')
  const [err, setErr] = useState('')
  const started = Date.now() >= +new Date(v.startAt)
  const refresh = () => { void cache.invalidateQueries({ queryKey: ['schedule'] }); void cache.invalidateQueries({ queryKey: ['slots'] }); void cache.invalidateQueries({ queryKey: ['move'] }) }
  const fail = (e: unknown) => { haptic.warn(); setErr(e instanceof ApiError ? (e.code === 'invalid_transition' || e.code === 'conflict' ? t('changed') : e.code === 'slot_taken' ? t('taken') : t('submitError')) : t('submitError')); refresh() }
  const ok = (msg: string) => { haptic.ok(); refresh(); onDone(msg) }
  const act = useMutation({ mutationFn: (b: { action: string; reason?: string }) => api('/appointments/' + v.id + '/transition', { ...b, expectedStatus: v.status }),
    onError: fail, onSuccess: (_d, b) => ok(t('done_' + b.action)) })
  const cancel = useMutation({ mutationFn: () => api('/appointments/' + v.id + '/cancel', { reason: reason || undefined, expectedStatus: v.status }), onError: fail, onSuccess: () => ok(t('done_cancel')) })
  const move = useMutation({ mutationFn: (startAt: string) => api('/appointments/' + v.id + '/reschedule', { startAt, expectedStatus: v.status }), onError: fail, onSuccess: () => ok(t('moved')) })
  const movable = v.segments.every(s => s.serviceId)
  const slots = useQuery({
    queryKey: ['move', v.id], enabled: asking === 'move' && movable,
    queryFn: () => { const f = DateTime.now().setZone(v.staff.timezone).startOf('day')
      return api<{ slots: Slot[] }>('/slots?' + new URLSearchParams({ serviceIds: v.segments.map(s => s.serviceId!).join(','), staffId: v.staff.id, from: f.toISODate()!, to: f.plus({ days: horizon }).toISODate()! })) }
  })
  const when = new Intl.DateTimeFormat(i18n.language, { weekday: 'long', day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit', timeZone: v.staff.timezone }).format(new Date(v.startAt))
  const busy = act.isPending || cancel.isPending || move.isPending
  const live = ['held', 'pending', 'confirmed'].includes(v.status)
  const c = v.client

  return <div className="backdrop" onClick={onClose}><div className="sheet" role="dialog" aria-modal="true" aria-label={t('visit')} onClick={e => e.stopPropagation()}>
    <div className="grab" aria-hidden="true" />
    <div className="sheet-head"><Avatar name={c?.name ?? '?'} large /><div><h2>{c?.name}</h2><span className={'status ' + v.status}>{t(v.status)}</span>
        {v.clientConfirmedAt && <span className="chip"><Check size={12} />{t('clientConfirmed')}</span>}</div>
      <button type="button" className="iconbtn" aria-label={t('close')} onClick={onClose}><X size={20} /></button></div>
    <p className="when-s num"><Clock size={14} /> {when} · {label(v.staff.name)}</p>
    {err && <div role="alert" className="alert err"><TriangleAlert size={20} /><span>{err}</span></div>}
    {asking === 'move' ? <>
      {movable ? <DayTimes slots={slots.data?.slots.filter(s => s.startAt !== v.startAt)} loading={slots.isPending} failed={slots.isError} retry={() => void slots.refetch()}
        zone={v.staff.timezone} horizon={horizon} date={date} onDate={setDate} onPick={s => move.mutate(s.startAt)} /> : <div className="alert"><TriangleAlert size={20} /><span>{t('customMove')}</span></div>}
      <div className="actions"><button type="button" className="secondary" onClick={() => setAsking(undefined)}>{t('back')}</button></div>
    </> : <>
      <ul className="timeline">{v.segments.map((s, i) => <li key={i}><span>{label(s.name)}</span><span className="d num">{t('duration', { n: s.durationMin })}</span></li>)}
        {v.bufferMin > 0 && <li className="buffer"><span>{t('buffer')}</span><span className="d num">{t('duration', { n: v.bufferMin })}</span></li>}</ul>
      <p className="total"><b>{t('total')}</b><b className="num">{money(v.priceTotal, v.currency, i18n.language)}</b></p>
      {v.depositRequired > 0 && <p className="info-line">{t('deposit')} · {money(v.depositRequired, v.currency, i18n.language)} · {t('pay_' + v.paymentStatus)}</p>}
      {c && <div className="contact">
        <a className="secondary" href={'tel:' + c.phone}><Phone size={16} />{c.phone}</a>
        {c.telegramId && <a className="secondary" href={'tg://user?id=' + c.telegramId}><MessageCircle size={16} />{t('openChat')}</a>}
        {c.noShowCount > 0 && <span className="chip warn"><AlertCircle size={12} />{t('noShows')}: {c.noShowCount}</span>}
        {c.botBlocked && <span className="chip warn">{t('botBlocked')}</span>}</div>}
      {v.comment && <p className="info-line">“{v.comment}”</p>}
      {asking === 'decline' || asking === 'cancel' ? <div className="reason">
        <label className="field"><span>{t('reason')}{asking === 'decline' ? ' *' : ''}</span><input type="text" maxLength={500} value={reason} onChange={e => setReason(e.target.value)} /></label>
        <div className="confirm"><button type="button" className="secondary" onClick={() => setAsking(undefined)}>{t('back')}</button>
          <button type="button" className="primary danger" disabled={busy || (asking === 'decline' && !reason.trim())}
            onClick={() => asking === 'decline' ? act.mutate({ action: 'decline', reason }) : cancel.mutate()}>{t(asking === 'decline' ? 'declineBtn' : 'cancelBtn')}</button></div></div>
      : <div className="actions">
        {(v.status === 'pending' || v.status === 'held') && <button type="button" className="primary" disabled={busy} onClick={() => act.mutate({ action: 'confirm' })}>
          <Check size={18} />{v.paymentStatus === 'claimed' ? t('confirmPay') : t('confirmBtn')}</button>}
        {v.status === 'confirmed' && started && <div className="two"><button type="button" className="primary" disabled={busy} onClick={() => act.mutate({ action: 'complete' })}><Check size={18} />{t('completeBtn')}</button>
          <button type="button" className="secondary" disabled={busy} onClick={() => act.mutate({ action: 'no_show' })}>{t('noShowBtn')}</button></div>}
        {v.status === 'completed' && <button type="button" className="secondary" disabled={busy} onClick={() => act.mutate({ action: 'no_show' })}>{t('noShowBtn')}</button>}
        {v.status === 'no_show' && <button type="button" className="secondary" disabled={busy} onClick={() => act.mutate({ action: 'complete' })}>{t('completeBtn')}</button>}
        {live && <div className="two"><button type="button" className="secondary" disabled={busy} onClick={() => { setErr(''); setDate(''); setAsking('move') }}>{t('reschedule')}</button>
          <button type="button" className="secondary danger" disabled={busy} onClick={() => { setErr(''); setAsking(v.status === 'confirmed' ? 'cancel' : 'decline') }}>{t(v.status === 'confirmed' ? 'cancelBtn' : 'declineBtn')}</button></div>}
      </div>}
    </>}
  </div></div>
}
