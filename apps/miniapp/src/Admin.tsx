import { useDeferredValue, useEffect, useState, type ReactNode } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { DateTime } from 'luxon'
import { AlertCircle, Check, Clock, Copy, Phone, Plus, Search, Send, TriangleAlert, X } from 'lucide-react'
import type { Labels } from '@app/shared'
import { api, ApiError } from './api'
import { haptic } from './platform'
import { Avatar, money } from './Summary'
import type { AppointmentView } from './Mine'
import type { Me } from './Team'

/* ------------------------------------------------------------------ shared bits */
export function Modal({ title, onClose, children }: { title: string; onClose: () => void; children: ReactNode }) {
  const { t } = useTranslation()
  return <div className="backdrop" onClick={onClose}><div className="sheet" role="dialog" aria-modal="true" aria-label={title} onClick={e => e.stopPropagation()}>
    <div className="grab" aria-hidden="true" />
    <div className="sheet-head"><div><h2>{title}</h2></div><button type="button" className="iconbtn" aria-label={t('close')} onClick={onClose}><X size={20} /></button></div>
    {children}</div></div>
}
function Toggle({ checked, onChange, children }: { checked: boolean; onChange: (v: boolean) => void; children: ReactNode }) {
  return <label className="consent"><input type="checkbox" checked={checked} onChange={e => onChange(e.target.checked)} /><span className="box" aria-hidden="true"><Check size={16} strokeWidth={3} /></span><span>{children}</span></label>
}
function Field({ label, children }: { label: string; children: ReactNode }) { return <label className="field"><span>{label}</span>{children}</label> }
function Err({ text }: { text: string }) { return text ? <div role="alert" className="alert err"><TriangleAlert size={20} /><span>{text}</span></div> : null }
function Load({ q }: { q: { isPending: boolean; isError: boolean; refetch: () => unknown } }) {
  const { t } = useTranslation()
  return <>{q.isPending && <div className="cards" role="status" aria-busy="true"><div className="skeleton card" /><div className="skeleton card" /></div>}
    {q.isError && <div role="alert" className="alert err"><TriangleAlert size={20} /><span>{t('error')}</span><button type="button" onClick={() => void q.refetch()}>{t('retry')}</button></div>}</>
}
const minor = (v: string) => Math.round((parseFloat(v.replace(',', '.')) || 0) * 100)
const major = (n: number) => String(n / 100)
const digits = (v: string) => v.replace(/\D/g, '')
function errText(e: unknown, t: (k: string) => string) {
  if (e instanceof ApiError) return e.code === 'invalid_request' ? t('invalid') : e.code === 'forbidden' ? t('a_forbidden') : e.code === 'conflicts_with_appointment' ? t('a_conflict') : t('submitError')
  return t('submitError')
}

/* ------------------------------------------------------------------ clients */
interface ClientRow { id: string; name: string; phone: string; telegramId: string | null; username?: string | null; notes: string | null; botBlocked: boolean; completedCount: number; noShowCount: number; lastVisitAt: string | null }

export function Clients() {
  const { t, i18n } = useTranslation()
  const [text, setText] = useState('')
  const q = useDeferredValue(text.trim())
  const [open, setOpen] = useState<ClientRow>()
  const list = useQuery({ queryKey: ['clients', q], queryFn: () => api<{ clients: ClientRow[] }>('/clients?limit=50' + (q ? '&q=' + encodeURIComponent(q) : '')) })
  const day = (iso: string | null) => iso ? new Intl.DateTimeFormat(i18n.language, { day: 'numeric', month: 'short', year: 'numeric' }).format(new Date(iso)) : '—'
  return <>
    <label className="search"><Search size={18} /><input type="text" placeholder={t('a_search')} value={text} onChange={e => setText(e.target.value)} aria-label={t('a_search')} /></label>
    <Load q={list} />
    {list.data && !list.data.clients.length && <div className="empty"><span className="tile" aria-hidden="true"><Search size={26} /></span><p>{t('a_noClients')}</p></div>}
    <div className="cards">{list.data?.clients.map(c => <button type="button" className="rowcard person" key={c.id} onClick={() => setOpen(c)}>
      <Avatar name={c.name} large />
      <span className="body"><strong>{c.name}</strong><span>{c.phone}</span>
        <span className="meta"><span className="chip num"><Check size={12} />{c.completedCount}</span>
          {c.noShowCount > 0 && <span className="chip warn num"><AlertCircle size={12} />{c.noShowCount}</span>}
          <span className="chip">{t('a_last')}: {day(c.lastVisitAt)}</span></span></span></button>)}</div>
    {open && <ClientSheet c={open} onClose={() => setOpen(undefined)} />}
  </>
}
function ClientSheet({ c, onClose }: { c: ClientRow; onClose: () => void }) {
  const { t, i18n } = useTranslation()
  const cache = useQueryClient()
  const detail = useQuery({ queryKey: ['client', c.id], queryFn: () => api<{ client: ClientRow; appointments: AppointmentView[] }>('/clients/' + c.id) })
  const [notes, setNotes] = useState(c.notes ?? '')
  const [msg, setMsg] = useState('')
  const save = useMutation({ mutationFn: () => api('/clients/' + c.id, { notes: notes.trim() || null }, true, 'PATCH'),
    onError: () => setMsg(t('submitError')), onSuccess: () => { haptic.ok(); setMsg(t('a_saved')); void cache.invalidateQueries({ queryKey: ['clients'] }) } })
  return <Modal title={c.name} onClose={onClose}>
    <div className="contact"><a className="secondary" href={'tel:' + c.phone}><Phone size={16} />{c.phone}</a>
      {c.telegramId && <a className="secondary" href={'tg://user?id=' + c.telegramId}><Send size={16} />{t('openChat')}</a>}
      {c.botBlocked && <span className="chip warn">{t('botBlocked')}</span>}</div>
    <Field label={t('a_notes')}><textarea maxLength={2000} value={notes} onChange={e => { setNotes(e.target.value); setMsg('') }} /></Field>
    <button type="button" className="primary wide" disabled={save.isPending || notes === (c.notes ?? '')} onClick={() => save.mutate()}>{t('a_save')}</button>
    {msg && <p className="info-line">{msg}</p>}
    <div className="label">{t('a_history')}</div>
    {detail.isPending && <div className="skeleton card" />}
    <ul className="history">{detail.data?.appointments.map(v => <li key={v.id}>
      <span className="num">{new Intl.DateTimeFormat(i18n.language, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', timeZone: v.staff.timezone }).format(new Date(v.startAt))}</span>
      <span>{v.segments.map(s => (s.name[i18n.language] ?? Object.values(s.name)[0])).join(' + ')}</span><span className={'status ' + v.status}>{t(v.status)}</span></li>)}</ul>
  </Modal>
}

/* ------------------------------------------------------------------ statistics */
interface Stats { statusCounts: Record<string, number>; currency: string; revenue: number; revenueByCurrency: Record<string, number>; noShowRate: number; repeatClients: number
  utilization: { staffId: string; name: Labels; workingMinutes: number; occupiedMinutes: number; rate: number }[]
  topServices: { serviceId: string | null; name: Labels; count: number; revenueByCurrency: Record<string, number> }[] }

export function StatsView({ me, label, zone }: { me: Me; label: (n: Labels) => string; zone: string }) {
  const { t, i18n } = useTranslation()
  const [period, setPeriod] = useState<'week' | 'month' | 'quarter'>('month')
  const [staff, setStaff] = useState('all')
  const now = DateTime.now().setZone(zone)
  const from = period === 'week' ? now.minus({ days: 6 }) : period === 'month' ? now.startOf('month') : now.minus({ days: 89 })
  const staffList = useQuery({ queryKey: ['admin-staff'], queryFn: () => api<{ staff: StaffRow[] }>('/admin/staff'), enabled: me.role === 'owner' })
  const st = useQuery({
    queryKey: ['stats', period, staff], refetchInterval: 60000,
    queryFn: () => api<Stats>('/stats?' + new URLSearchParams({ from: from.toISODate()!, to: now.toISODate()!, ...(staff !== 'all' ? { staffId: staff } : {}) }))
  })
  const d = st.data
  const total = d ? Object.values(d.statusCounts).reduce((a, b) => a + b, 0) : 0
  const pct = (n: number) => new Intl.NumberFormat(i18n.language, { style: 'percent', maximumFractionDigits: 0 }).format(n)
  return <>
    <div className="chips">{(['week', 'month', 'quarter'] as const).map(p => <button type="button" key={p} aria-pressed={period === p} onClick={() => setPeriod(p)}>{t('a_p_' + p)}</button>)}
      {me.role === 'owner' && staffList.data && <><span className="vr" aria-hidden="true" />
        <button type="button" aria-pressed={staff === 'all'} onClick={() => setStaff('all')}>{t('allStaff')}</button>
        {staffList.data.staff.map(m => <button type="button" key={m.id} aria-pressed={staff === m.id} onClick={() => setStaff(m.id)}>{label(m.name)}</button>)}</>}</div>
    <Load q={st} />
    {d && <>
      <div className="tiles">
        <div className="stat"><small>{t('a_revenue')}</small><b className="num">{money(d.revenue, d.currency, i18n.language)}</b></div>
        <div className="stat"><small>{t('a_bookings')}</small><b className="num">{total}</b></div>
        <div className="stat"><small>{t('a_noShowRate')}</small><b className="num">{pct(d.noShowRate)}</b></div>
        <div className="stat"><small>{t('a_repeat')}</small><b className="num">{d.repeatClients}</b></div></div>
      <div className="label">{t('a_byStatus')}</div>
      <div className="statuses">{Object.entries(d.statusCounts).filter(([, n]) => n > 0).map(([s, n]) => <span key={s} className={'status ' + s}>{t(s)} · {n}</span>)}{!total && <p className="info-line">{t('noVisits')}</p>}</div>
      <div className="label">{t('a_load')}</div>
      <div className="bars">{d.utilization.map(u => <div key={u.staffId} className="bar-row"><span>{label(u.name)}</span>
        <span className="track"><i style={{ width: Math.min(100, Math.round(u.rate * 100)) + '%' }} /></span><b className="num">{pct(u.rate)}</b></div>)}</div>
      {d.topServices.length > 0 && <><div className="label">{t('a_top')}</div>
        <ol className="toplist">{d.topServices.slice(0, 6).map((s, i) => <li key={(s.serviceId ?? 'x') + i}><span>{label(s.name)}</span><b className="num">{s.count}</b></li>)}</ol></>}
    </>}
  </>
}

/* ------------------------------------------------------------------ services */
interface ServiceRow { id: string; name: Labels; description: Labels; duration_min: number; buffer_min: number; price_amount: number; deposit_type: 'none' | 'fixed' | 'percent'; deposit_value: number
  sort_order: number; is_active: boolean; staff: { staffId: string; priceOverride: number | null; durationOverride: number | null }[] }
interface StaffRow { id: string; name: Labels; bio: Labels; timezone: string; priority: number; is_active: boolean; telegramLinked: boolean; inviteActive: boolean }

export function ServicesAdmin({ label, currency, langs }: { label: (n: Labels) => string; currency: string; langs: string[] }) {
  const { t, i18n } = useTranslation()
  const list = useQuery({ queryKey: ['admin-services'], queryFn: () => api<{ services: ServiceRow[] }>('/admin/services') })
  const staff = useQuery({ queryKey: ['admin-staff'], queryFn: () => api<{ staff: StaffRow[] }>('/admin/staff') })
  const [open, setOpen] = useState<ServiceRow | 'new'>()
  return <>
    <button type="button" className="primary wide" onClick={() => setOpen('new')}><Plus size={18} />{t('a_newService')}</button>
    <Load q={list} />
    <div className="cards" style={{ marginTop: 14 }}>{list.data?.services.map(s => <button type="button" className="rowcard person" key={s.id} onClick={() => setOpen(s)} style={{ opacity: s.is_active ? 1 : 0.55 }}>
      <span className="tile" aria-hidden="true"><Clock size={22} /></span>
      <span className="body"><strong>{label(s.name)}</strong>
        <span className="meta"><span className="chip num">{t('duration', { n: s.duration_min })}</span><span className="chip price num">{money(s.price_amount, currency, i18n.language)}</span>
          {s.deposit_type !== 'none' && <span className="chip">{t('deposit')}</span>}{!s.is_active && <span className="chip warn">{t('a_off')}</span>}</span></span></button>)}</div>
    {open && staff.data && <ServiceSheet s={open === 'new' ? undefined : open} staff={staff.data.staff} currency={currency} langs={langs} label={label} onClose={() => setOpen(undefined)} />}
  </>
}
function ServiceSheet({ s, staff, currency, langs, label, onClose }: { s?: ServiceRow; staff: StaffRow[]; currency: string; langs: string[]; label: (n: Labels) => string; onClose: () => void }) {
  const { t } = useTranslation()
  const cache = useQueryClient()
  const [names, setNames] = useState<Labels>(Object.fromEntries(langs.map(l => [l, s?.name[l] ?? ''])))
  const [desc, setDesc] = useState<Labels>(Object.fromEntries(langs.map(l => [l, s?.description[l] ?? ''])))
  const [f, setF] = useState({ min: String(s?.duration_min ?? 60), buffer: String(s?.buffer_min ?? 0), price: major(s?.price_amount ?? 0), depType: s?.deposit_type ?? 'none', dep: s ? (s.deposit_type === 'percent' ? String(s.deposit_value) : major(s.deposit_value)) : '0', active: s?.is_active ?? true })
  const [linked, setLinked] = useState<Set<string>>(new Set(s?.staff.map(x => x.staffId) ?? []))
  const [err, setErr] = useState('')
  const save = useMutation({
    mutationFn: async () => {
      const body = { name: Object.fromEntries(Object.entries(names).filter(([, v]) => v.trim()).map(([k, v]) => [k, v.trim()])),
        description: Object.fromEntries(Object.entries(desc).filter(([, v]) => v.trim()).map(([k, v]) => [k, v.trim()])),
        duration_min: Number(f.min), buffer_min: Number(f.buffer || 0), price_amount: minor(f.price), deposit_type: f.depType,
        deposit_value: f.depType === 'none' ? 0 : f.depType === 'percent' ? Number(f.dep) : minor(f.dep), is_active: f.active }
      const saved = s ? await api<{ id?: string; service?: { id: string } }>('/admin/services/' + s.id, body, true, 'PATCH') : await api<{ id?: string; service?: { id: string } }>('/admin/services', body, true)
      const id = s?.id ?? saved.id ?? saved.service?.id
      if (id) await api('/admin/services/' + id + '/staff', [...linked].map(staffId => ({ staffId, priceOverride: s?.staff.find(x => x.staffId === staffId)?.priceOverride ?? null, durationOverride: s?.staff.find(x => x.staffId === staffId)?.durationOverride ?? null })), true, 'PUT')
    },
    onError: e => setErr(errText(e, t)),
    onSuccess: () => { haptic.ok(); void cache.invalidateQueries({ queryKey: ['admin-services'] }); void cache.invalidateQueries({ queryKey: ['catalog'] }); onClose() }
  })
  const valid = Object.values(names).some(v => v.trim()) && Number(f.min) > 0 && f.price !== ''
  return <Modal title={s ? label(s.name) : t('a_newService')} onClose={onClose}>
    <Err text={err} />
    {langs.map(l => <Field key={l} label={t('a_name') + ' (' + l.toUpperCase() + ')'}><input type="text" maxLength={150} value={names[l] ?? ''} onChange={e => setNames({ ...names, [l]: e.target.value })} /></Field>)}
    {langs.map(l => <Field key={'d' + l} label={t('a_desc') + ' (' + l.toUpperCase() + ')'}><input type="text" maxLength={500} value={desc[l] ?? ''} onChange={e => setDesc({ ...desc, [l]: e.target.value })} /></Field>)}
    <div className="grid3">
      <Field label={t('customMin')}><input type="text" inputMode="numeric" value={f.min} onChange={e => setF({ ...f, min: digits(e.target.value) })} /></Field>
      <Field label={t('customBuffer')}><input type="text" inputMode="numeric" value={f.buffer} onChange={e => setF({ ...f, buffer: digits(e.target.value) })} /></Field>
      <Field label={t('customPrice') + ' (' + currency + ')'}><input type="text" inputMode="decimal" value={f.price} onChange={e => setF({ ...f, price: e.target.value.replace(/[^\d.,]/g, '') })} /></Field></div>
    <div className="label">{t('deposit')}</div>
    <div className="chips">{(['none', 'fixed', 'percent'] as const).map(k => <button type="button" key={k} aria-pressed={f.depType === k} onClick={() => setF({ ...f, depType: k, dep: k === 'none' ? '0' : f.dep === '0' ? (k === 'percent' ? '30' : '100') : f.dep })}>{t('a_dep_' + k)}</button>)}</div>
    {f.depType !== 'none' && <Field label={f.depType === 'percent' ? t('a_depPercent') : t('a_depFixed') + ' (' + currency + ')'}><input type="text" inputMode="decimal" value={f.dep} onChange={e => setF({ ...f, dep: e.target.value.replace(/[^\d.,]/g, '') })} /></Field>}
    <div className="label">{t('a_whoDoes')}</div>
    <div className="chips wrap">{staff.filter(m => m.is_active || linked.has(m.id)).map(m => <button type="button" key={m.id} aria-pressed={linked.has(m.id)} onClick={() => { const n = new Set(linked); n.has(m.id) ? n.delete(m.id) : n.add(m.id); setLinked(n) }}>
      {linked.has(m.id) && <Check size={14} />}{label(m.name)}</button>)}</div>
    <Toggle checked={f.active} onChange={v => setF({ ...f, active: v })}>{t('a_active')}</Toggle>
    <button type="button" className="primary wide" disabled={!valid || save.isPending} onClick={() => { setErr(''); save.mutate() }}>{t('a_save')}</button>
  </Modal>
}

/* ------------------------------------------------------------------ staff, hours, time off */
export function StaffAdmin({ me, label }: { me: Me; label: (n: Labels) => string }) {
  const { t } = useTranslation()
  const list = useQuery({ queryKey: ['admin-staff'], queryFn: () => api<{ staff: StaffRow[] }>('/admin/staff') })
  const [open, setOpen] = useState<StaffRow>()
  return <>
    <Load q={list} />
    <div className="cards">{list.data?.staff.filter(m => me.role === 'owner' || m.id === me.staffId).map(m => <button type="button" className="rowcard person" key={m.id} onClick={() => setOpen(m)} style={{ opacity: m.is_active ? 1 : 0.55 }}>
      <Avatar name={label(m.name)} large /><span className="body"><strong>{label(m.name)}</strong>
        <span className="meta"><span className="chip">{m.timezone}</span>{m.telegramLinked ? <span className="chip ok">{t('a_linked')}</span> : <span className="chip warn">{m.inviteActive ? t('a_inviteSent') : t('a_notLinked')}</span>}
          {!m.is_active && <span className="chip warn">{t('a_off')}</span>}</span></span></button>)}</div>
    {open && <StaffSheet m={open} me={me} label={label} onClose={() => setOpen(undefined)} />}
  </>
}
interface Hour { weekday: number; start: string; end: string }
function StaffSheet({ m, me, label, onClose }: { m: StaffRow; me: Me; label: (n: Labels) => string; onClose: () => void }) {
  const { t, i18n } = useTranslation()
  const cache = useQueryClient()
  const owner = me.role === 'owner'
  const [name, setName] = useState<Labels>(m.name)
  const [active, setActive] = useState(m.is_active)
  const [zone, setZone] = useState(m.timezone)
  const [hours, setHours] = useState<Hour[]>()
  const [msg, setMsg] = useState('')
  const [err, setErr] = useState('')
  const [link, setLink] = useState('')
  const wh = useQuery({ queryKey: ['hours', m.id], queryFn: () => api<{ workingHours: Hour[] }>('/staff/' + m.id + '/working-hours') })
  useEffect(() => { if (wh.data && !hours) setHours(wh.data.workingHours) }, [wh.data, hours])
  const now = DateTime.now().setZone(zone)
  const off = useQuery({ queryKey: ['time-off', m.id], queryFn: () => api<{ timeOff: { id: string; start_at: string; end_at: string; reason: string | null }[] }>('/time-off?' + new URLSearchParams({ staffId: m.id, from: now.toISODate()!, to: now.plus({ days: 120 }).toISODate()! })) })
  const [blk, setBlk] = useState({ date: now.toISODate()!, from: '09:00', to: '18:00', reason: '' })
  const done = (text: string) => { haptic.ok(); setMsg(text); setErr('') }
  const prof = useMutation({ mutationFn: () => api('/admin/staff/' + m.id, { name: Object.fromEntries(Object.entries(name).filter(([, v]) => v.trim())), timezone: zone, ...(owner ? { is_active: active } : {}) }, true, 'PATCH'),
    onError: e => setErr(errText(e, t)), onSuccess: () => { done(t('a_saved')); void cache.invalidateQueries({ queryKey: ['admin-staff'] }); void cache.invalidateQueries({ queryKey: ['slots'] }) } })
  const sched = useMutation({ mutationFn: () => api('/staff/' + m.id + '/working-hours', hours ?? [], true, 'PUT'),
    onError: e => setErr(errText(e, t)), onSuccess: () => { done(t('a_saved')); void cache.invalidateQueries({ queryKey: ['hours', m.id] }); void cache.invalidateQueries({ queryKey: ['slots'] }) } })
  const invite = useMutation({ mutationFn: () => api<{ url: string }>('/staff/' + m.id + '/invite', undefined, true),
    onError: e => setErr(errText(e, t)), onSuccess: r => { setLink(r.url); void cache.invalidateQueries({ queryKey: ['admin-staff'] }) } })
  const block = useMutation({
    mutationFn: () => api('/time-off', { staffId: m.id, startAt: DateTime.fromISO(blk.date + 'T' + blk.from, { zone }).toUTC().toISO(), endAt: DateTime.fromISO(blk.date + 'T' + blk.to, { zone }).toUTC().toISO(), reason: blk.reason || undefined }),
    onError: e => setErr(errText(e, t)), onSuccess: () => { done(t('a_blocked')); void cache.invalidateQueries({ queryKey: ['time-off', m.id] }); void cache.invalidateQueries({ queryKey: ['slots'] }) } })
  const unblock = useMutation({ mutationFn: (id: string) => api('/time-off/' + id, undefined, false, 'DELETE'),
    onError: e => setErr(errText(e, t)), onSuccess: () => { void cache.invalidateQueries({ queryKey: ['time-off', m.id] }); void cache.invalidateQueries({ queryKey: ['slots'] }) } })
  const days = [1, 2, 3, 4, 5, 6, 7]
  const dayName = (w: number) => new Intl.DateTimeFormat(i18n.language, { weekday: 'long' }).format(new Date(Date.UTC(2024, 0, w)))
  const setHour = (i: number, patch: Partial<Hour>) => setHours((hours ?? []).map((h, j) => (j === i ? { ...h, ...patch } : h)))
  return <Modal title={label(m.name)} onClose={onClose}>
    <Err text={err} />{msg && <div role="status" className="alert okay"><Check size={20} /><span>{msg}</span></div>}
    {Object.keys(name).length > 0 && Object.entries(name).map(([l, v]) => <Field key={l} label={t('a_name') + ' (' + l.toUpperCase() + ')'}><input type="text" maxLength={150} value={v} onChange={e => setName({ ...name, [l]: e.target.value })} /></Field>)}
    <Field label={t('a_zone')}><input type="text" value={zone} onChange={e => setZone(e.target.value)} placeholder="Europe/Kyiv" /></Field>
    {owner && <Toggle checked={active} onChange={setActive}>{t('a_activeStaff')}</Toggle>}
    <button type="button" className="primary wide" disabled={prof.isPending} onClick={() => { setErr(''); prof.mutate() }}>{t('a_save')}</button>

    <div className="label">{t('a_hours')}</div>
    {wh.isPending && <div className="skeleton card" />}
    {hours && days.map(w => <div key={w} className="hours-day"><b>{dayName(w)}</b>
      <div>{hours.map((h, i) => h.weekday === w && <div className="hours-row" key={i}>
        <input type="time" value={h.start} onChange={e => setHour(i, { start: e.target.value })} aria-label={t('timeLabel')} />
        <span>–</span><input type="time" value={h.end} onChange={e => setHour(i, { end: e.target.value })} aria-label={t('timeLabel')} />
        <button type="button" className="iconbtn" aria-label={t('a_remove')} onClick={() => setHours(hours.filter((_, j) => j !== i))}><X size={16} /></button></div>)}
        <button type="button" className="link" onClick={() => setHours([...hours, { weekday: w, start: '09:00', end: '18:00' }])}><Plus size={14} />{t('a_addInterval')}</button></div></div>)}
    {hours && <button type="button" className="primary wide" disabled={sched.isPending} onClick={() => { setErr(''); sched.mutate() }}>{t('a_saveHours')}</button>}
    <p className="info-line">{t('a_hoursHint')}</p>

    <div className="label">{t('a_timeOff')}</div>
    <ul className="history">{off.data?.timeOff.map(b => <li key={b.id}><span className="num">{new Intl.DateTimeFormat(i18n.language, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', timeZone: zone }).format(new Date(b.start_at))} – {new Intl.DateTimeFormat(i18n.language, { hour: '2-digit', minute: '2-digit', timeZone: zone }).format(new Date(b.end_at))}</span>
      <span>{b.reason ?? ''}</span><button type="button" className="iconbtn" aria-label={t('a_remove')} onClick={() => unblock.mutate(b.id)}><X size={16} /></button></li>)}</ul>
    <div className="grid3"><Field label={t('dateLabel')}><input type="date" value={blk.date} onChange={e => setBlk({ ...blk, date: e.target.value })} /></Field>
      <Field label={t('a_from')}><input type="time" value={blk.from} onChange={e => setBlk({ ...blk, from: e.target.value })} /></Field>
      <Field label={t('a_to')}><input type="time" value={blk.to} onChange={e => setBlk({ ...blk, to: e.target.value })} /></Field></div>
    <Field label={t('reason')}><input type="text" maxLength={200} value={blk.reason} onChange={e => setBlk({ ...blk, reason: e.target.value })} /></Field>
    <button type="button" className="secondary" disabled={block.isPending || blk.from >= blk.to} onClick={() => { setErr(''); block.mutate() }}>{t('a_block')}</button>

    {owner && !m.telegramLinked && <><div className="label">{t('a_invite')}</div>
      {link ? <div className="invite"><input type="text" readOnly value={link} onFocus={e => e.target.select()} aria-label={t('a_invite')} />
        <button type="button" className="secondary" onClick={() => { void navigator.clipboard?.writeText(link); haptic.ok(); setMsg(t('a_copied')) }}><Copy size={16} />{t('a_copy')}</button></div>
        : <button type="button" className="secondary" disabled={invite.isPending} onClick={() => invite.mutate()}><Send size={16} />{t('a_makeInvite')}</button>}
      <p className="info-line">{t('a_inviteHint')}</p></>}
  </Modal>
}

/* ------------------------------------------------------------------ settings */
interface SettingsData { business: { name: string; description: string; address: string | null; map_url: string | null; contacts: string | null; timezone: string; currency: string; default_language: string; enabled_languages: string[]; policy_url: string | null }
  settings: { slot_step_min: number; min_notice_hours: number; max_advance_days: number; cancel_window_hours: number; auto_confirm: boolean; hold_minutes: number; reminder_offsets_min: number[]; pending_timeout_hours: number | null; deposit_requisites: string | null; deposit_link: string | null; digest_time: string | null } }

interface LedgerState { sink: 'google' | 'local' | null; lastSuccessAt: string | null; pending: number; errors: number; lastError: string | null; spreadsheetUrl: string | null; localPath: string | null }

/** Owner-only status of the one-way export to the accounting sheet. */
function LedgerStatus() {
  const { t, i18n } = useTranslation()
  const q = useQuery({ queryKey: ['ledger-status'], queryFn: () => api<LedgerState>('/admin/ledger-status'), refetchInterval: 30000 })
  const d = q.data
  if (!d) return null
  const bad = !!d.lastError && d.errors > 0 || (!!d.lastError && !d.lastSuccessAt)
  const when = d.lastSuccessAt ? new Intl.DateTimeFormat(i18n.language, { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(d.lastSuccessAt)) : t('a_ledgerNever')
  return <div className={'reqs' + (bad ? ' bad' : '')} role="status">
    <strong>{t('a_ledger')}</strong>
    <p>{t('a_ledgerLast', { when })} · {t('a_ledgerQueue', { n: d.pending })}</p>
    {bad && <p>{d.lastError}</p>}
    {d.spreadsheetUrl && <a href={d.spreadsheetUrl} target="_blank" rel="noreferrer">{t('a_ledgerOpen')}</a>}
    {d.localPath && <p>{t('a_ledgerLocal')}</p>}
  </div>
}

export function SettingsAdmin() {
  const { t } = useTranslation()
  const cache = useQueryClient()
  const q = useQuery({ queryKey: ['settings'], queryFn: () => api<SettingsData>('/admin/settings') })
  const [b, setB] = useState<SettingsData['business']>()
  const [s, setS] = useState<Record<string, string | boolean>>()
  const [msg, setMsg] = useState('')
  const [err, setErr] = useState('')
  useEffect(() => {
    if (q.data && !b) {
      setB(q.data.business)
      const x = q.data.settings
      setS({ slot: String(x.slot_step_min), notice: String(x.min_notice_hours), advance: String(x.max_advance_days), cancel: String(x.cancel_window_hours), auto: x.auto_confirm, hold: String(x.hold_minutes),
        reminders: x.reminder_offsets_min.join(', '), pending: x.pending_timeout_hours === null ? '' : String(x.pending_timeout_hours), req: x.deposit_requisites ?? '', link: x.deposit_link ?? '', digest: x.digest_time ?? '' })
    }
  }, [q.data, b])
  const save = useMutation({
    mutationFn: () => api('/admin/settings', {
      business: { name: b!.name, description: b!.description, address: b!.address || null, map_url: b!.map_url || null, contacts: b!.contacts || null, timezone: b!.timezone, currency: b!.currency, policy_url: b!.policy_url || null },
      settings: { slot_step_min: Number(s!.slot), min_notice_hours: Number(s!.notice), max_advance_days: Number(s!.advance), cancel_window_hours: Number(s!.cancel), auto_confirm: s!.auto, hold_minutes: Number(s!.hold),
        reminder_offsets_min: String(s!.reminders).split(/[,\s]+/).filter(Boolean).map(Number), pending_timeout_hours: s!.pending === '' ? null : Number(s!.pending),
        deposit_requisites: String(s!.req).trim() || null, deposit_link: String(s!.link).trim() || null, digest_time: s!.digest === '' ? null : s!.digest }
    }, true, 'PATCH'),
    onError: e => { setMsg(''); setErr(errText(e, t)) }, onSuccess: () => { haptic.ok(); setErr(''); setMsg(t('a_saved')); void cache.invalidateQueries({ queryKey: ['settings'] }); void cache.invalidateQueries({ queryKey: ['catalog'] }) }
  })
  const set = (k: string, v: string | boolean) => { setS({ ...s!, [k]: v }); setMsg('') }
  const sb = (k: keyof SettingsData['business'], v: string) => { setB({ ...b!, [k]: v }); setMsg('') }
  return <>
    <Load q={q} />
    <LedgerStatus />
    {b && s && <form onSubmit={e => { e.preventDefault(); setErr(''); save.mutate() }}>
      <Err text={err} />{msg && <div role="status" className="alert okay"><Check size={20} /><span>{msg}</span></div>}
      <div className="label">{t('a_business')}</div>
      <Field label={t('a_name')}><input type="text" required maxLength={150} value={b.name} onChange={e => sb('name', e.target.value)} /></Field>
      <Field label={t('a_desc')}><input type="text" maxLength={1000} value={b.description} onChange={e => sb('description', e.target.value)} /></Field>
      <Field label={t('a_address')}><input type="text" maxLength={500} value={b.address ?? ''} onChange={e => sb('address', e.target.value)} /></Field>
      <Field label={t('a_mapUrl')}><input type="text" inputMode="url" value={b.map_url ?? ''} onChange={e => sb('map_url', e.target.value)} /></Field>
      <Field label={t('a_contacts')}><input type="text" maxLength={1000} value={b.contacts ?? ''} onChange={e => sb('contacts', e.target.value)} /></Field>
      <Field label={t('a_policy')}><input type="text" inputMode="url" value={b.policy_url ?? ''} onChange={e => sb('policy_url', e.target.value)} /></Field>
      <div className="grid2"><Field label={t('a_zone')}><input type="text" value={b.timezone} onChange={e => sb('timezone', e.target.value)} /></Field>
        <Field label={t('a_currency')}><input type="text" maxLength={3} value={b.currency} onChange={e => sb('currency', e.target.value.toUpperCase())} /></Field></div>
      <div className="label">{t('a_rules')}</div>
      <div className="grid3"><Field label={t('a_slot')}><input type="text" inputMode="numeric" value={s.slot as string} onChange={e => set('slot', digits(e.target.value))} /></Field>
        <Field label={t('a_notice')}><input type="text" inputMode="numeric" value={s.notice as string} onChange={e => set('notice', digits(e.target.value))} /></Field>
        <Field label={t('a_advance')}><input type="text" inputMode="numeric" value={s.advance as string} onChange={e => set('advance', digits(e.target.value))} /></Field></div>
      <div className="grid3"><Field label={t('a_cancelWin')}><input type="text" inputMode="numeric" value={s.cancel as string} onChange={e => set('cancel', digits(e.target.value))} /></Field>
        <Field label={t('a_hold')}><input type="text" inputMode="numeric" value={s.hold as string} onChange={e => set('hold', digits(e.target.value))} /></Field>
        <Field label={t('a_pending')}><input type="text" inputMode="numeric" value={s.pending as string} onChange={e => set('pending', digits(e.target.value))} placeholder="—" /></Field></div>
      <Toggle checked={s.auto as boolean} onChange={v => set('auto', v)}>{t('a_auto')}</Toggle>
      <Field label={t('a_reminders')}><input type="text" value={s.reminders as string} onChange={e => set('reminders', e.target.value.replace(/[^\d,\s]/g, ''))} /></Field>
      <Field label={t('a_digest')}><input type="time" value={s.digest as string} onChange={e => set('digest', e.target.value)} /></Field>
      <div className="label">{t('a_prepay')}</div>
      <Field label={t('a_requisites')}><textarea maxLength={4000} value={s.req as string} onChange={e => set('req', e.target.value)} /></Field>
      <Field label={t('a_payLink')}><input type="text" inputMode="url" value={s.link as string} onChange={e => set('link', e.target.value)} /></Field>
      <button className="primary wide" disabled={save.isPending}>{t('a_save')}</button>
    </form>}
  </>
}
