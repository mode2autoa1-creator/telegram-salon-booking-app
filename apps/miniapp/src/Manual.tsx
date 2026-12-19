import { useEffect, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { DateTime } from 'luxon'
import { Check, Clock, TriangleAlert } from 'lucide-react'
import type { Catalog, Labels, Member, Slot } from '@app/shared'
import { api, ApiError } from './api'
import { haptic } from './platform'
import { Avatar, money } from './Summary'
import { DayTimes } from './Times'
import { channelIcons, type Me } from './Team'

const channels = ['instagram', 'phone', 'walk_in', 'other'] as const

/** Manual booking from any channel: takes the slot exactly like a Mini App booking. */
export function Manual({ me, label, zone, horizon, currency, onDone }: {
  me: Me; label: (n: Labels) => string; zone: string; horizon: number; currency: string; onDone: (date: string, message: string) => void
}) {
  const { t, i18n } = useTranslation()
  const cache = useQueryClient()
  const [mode, setMode] = useState<'services' | 'custom'>('services')
  const [ids, setIds] = useState<string[]>([])
  const [staffId, setStaff] = useState(me.staffId ?? '')
  const [channel, setChannel] = useState<(typeof channels)[number]>('instagram')
  const [date, setDate] = useState('')
  const [picked, setPicked] = useState<Slot>()
  const [cDate, setCDate] = useState(DateTime.now().setZone(zone).toISODate()!)
  const [cTime, setCTime] = useState('12:00')
  const [custom, setCustom] = useState({ name: '', min: '60', price: '', buffer: '0' })
  const [name, setName] = useState('')
  const [phone, setPhone] = useState('')
  const [ignore, setIgnore] = useState(false)
  const [err, setErr] = useState('')
  const catalog = useQuery({ queryKey: ['catalog'], queryFn: () => api<Catalog>('/services') })
  const services = catalog.data?.services ?? []
  // Staff roster for the owner: everyone who performs at least one service.
  const roster = useQuery({
    queryKey: ['roster', services.map(s => s.id)], enabled: me.role === 'owner' && services.length > 0,
    queryFn: async () => {
      const all = await Promise.all(services.map(s => api<{ staff: Member[] }>('/staff?serviceIds=' + s.id)))
      return [...new Map(all.flatMap(r => r.staff).map(m => [m.id, m])).values()].sort((a, b) => a.priority - b.priority)
    }
  })
  useEffect(() => { if (!staffId && roster.data?.[0]) setStaff(roster.data[0].id) }, [roster.data, staffId])
  const member = roster.data?.find(m => m.id === staffId)
  const staffZone = member?.timezone ?? zone
  const eligible = useQuery({
    queryKey: ['eligible', ids], enabled: mode === 'services' && ids.length > 0,
    queryFn: () => api<{ staff: Member[] }>('/staff?' + new URLSearchParams({ serviceIds: ids.join(',') }))
  })
  const can = !eligible.data || eligible.data.staff.some(m => m.id === staffId)
  const from = DateTime.now().setZone(staffZone).startOf('day')
  const slots = useQuery({
    queryKey: ['slots', ids, staffId, from.toISODate()], enabled: mode === 'services' && ids.length > 0 && !!staffId && can,
    queryFn: () => api<{ slots: Slot[] }>('/slots?' + new URLSearchParams({ serviceIds: ids.join(','), staffId, from: from.toISODate()!, to: from.plus({ days: horizon }).toISODate()! }))
  })
  const startAt = mode === 'services' ? picked?.startAt : DateTime.fromISO(cDate + 'T' + cTime, { zone: staffZone }).toUTC().toISO() ?? undefined
  const customOk = custom.name.trim() && Number(custom.min) > 0 && custom.price !== '' && Number(custom.price) >= 0
  const valid = !!startAt && !!staffId && !!name.trim() && phone.trim().length >= 7 && (mode === 'services' ? ids.length > 0 && !!picked : !!customOk)
  const save = useMutation({
    mutationFn: () => api<{ startAt: string }>('/appointments/manual', {
      staffId, startAt, name, phone, channel, ignore_rules: ignore,
      ...(mode === 'services' ? { serviceIds: ids } : { segments: [{ serviceId: null, name: custom.name.trim(), durationMin: Math.round(Number(custom.min)),
        price: Math.round(Number(custom.price) * 100), bufferMin: Math.round(Number(custom.buffer) || 0) }] })
    }),
    onError: e => { haptic.warn(); setErr(e instanceof ApiError && e.code === 'slot_taken' ? t('taken') : e instanceof ApiError && e.code === 'invalid_request' ? t('invalid') : t('submitError'))
      void cache.invalidateQueries({ queryKey: ['slots'] }) },
    onSuccess: r => { haptic.ok(); void cache.invalidateQueries({ queryKey: ['schedule'] }); void cache.invalidateQueries({ queryKey: ['slots'] })
      onDone(DateTime.fromISO(r.startAt, { zone: staffZone }).toISODate()!, t('manualSaved')) }
  })
  const toggle = (id: string) => { haptic.tap(); setPicked(undefined); setIds(p => p.includes(id) ? p.filter(x => x !== id) : [...p, id]) }
  const pickedWhen = picked && new Intl.DateTimeFormat(i18n.language, { weekday: 'short', day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit', timeZone: staffZone }).format(new Date(picked.startAt))

  return <form onSubmit={e => { e.preventDefault(); if (valid && !save.isPending) { setErr(''); save.mutate() } }}>
    {err && <div role="alert" className="alert err"><TriangleAlert size={20} /><span>{err}</span></div>}
    <div className="label">{t('channel')}</div>
    <div className="chips wrap">{channels.map(c => { const Icon = channelIcons[c]; return <button type="button" key={c} aria-pressed={channel === c} onClick={() => setChannel(c)}><Icon size={14} />{t('channel_' + c)}</button> })}</div>

    {me.role === 'owner' && roster.data && <><div className="label">{t('master')}</div>
      <div className="strip" role="group">{roster.data.map(m => <button type="button" className="staff" key={m.id} aria-pressed={staffId === m.id}
        onClick={() => { setStaff(m.id); setPicked(undefined) }}><Avatar name={label(m.name)} />{label(m.name)}</button>)}</div></>}

    <div className="seg" role="tablist">{(['services', 'custom'] as const).map(m => <button key={m} type="button" role="tab" aria-selected={mode === m}
      onClick={() => { setMode(m); setPicked(undefined) }}>{t(m === 'services' ? 'fromPrice' : 'customService')}</button>)}</div>

    {mode === 'services' ? <>
      <div className="chips wrap">{services.map(s => <button type="button" key={s.id} aria-pressed={ids.includes(s.id)} onClick={() => toggle(s.id)}>
        {ids.includes(s.id) && <Check size={14} />}{label(s.name)}<small className="num">{t('duration', { n: s.durationMin })} · {money(s.price, currency, i18n.language)}</small></button>)}</div>
      {ids.length > 0 && !can && <div className="alert"><TriangleAlert size={20} /><span>{t('cannotDo')}</span></div>}
      {ids.length > 0 && can && (picked ? <div className="picked"><Clock size={16} /><b className="num">{pickedWhen}</b>
        <button type="button" className="secondary" onClick={() => setPicked(undefined)}>{t('change')}</button></div>
        : <DayTimes slots={slots.data?.slots} loading={slots.isPending} failed={slots.isError} retry={() => void slots.refetch()} zone={staffZone} horizon={horizon}
          date={date} onDate={setDate} onPick={s => { haptic.select(); setPicked(s) }} />)}
    </> : <>
      <label className="field"><span>{t('customName')}</span><input type="text" maxLength={150} value={custom.name} onChange={e => setCustom({ ...custom, name: e.target.value })} /></label>
      <div className="grid3">
        <label className="field"><span>{t('customMin')}</span><input type="text" inputMode="numeric" value={custom.min} onChange={e => setCustom({ ...custom, min: e.target.value.replace(/\D/g, '') })} /></label>
        <label className="field"><span>{t('customPrice')} ({currency})</span><input type="text" inputMode="decimal" value={custom.price} onChange={e => setCustom({ ...custom, price: e.target.value.replace(',', '.').replace(/[^\d.]/g, '') })} /></label>
        <label className="field"><span>{t('customBuffer')}</span><input type="text" inputMode="numeric" value={custom.buffer} onChange={e => setCustom({ ...custom, buffer: e.target.value.replace(/\D/g, '') })} /></label></div>
      <div className="grid2">
        <label className="field"><span>{t('dateLabel')}</span><input type="date" value={cDate} onChange={e => setCDate(e.target.value)} /></label>
        <label className="field"><span>{t('timeLabel')}</span><input type="time" step={300} value={cTime} onChange={e => setCTime(e.target.value)} /></label></div>
    </>}

    <div className="label">{t('client')}</div>
    <label className="field"><span>{t('name')}</span><input type="text" required maxLength={100} value={name} onChange={e => setName(e.target.value)} /></label>
    <label className="field"><span>{t('phone')}</span><input type="tel" required inputMode="tel" placeholder="+380…" maxLength={40} value={phone} onChange={e => setPhone(e.target.value)} /></label>
    <label className="consent"><input type="checkbox" checked={ignore} onChange={e => setIgnore(e.target.checked)} /><span className="box" aria-hidden="true"><Check size={16} strokeWidth={3} /></span><span>{t('ignoreRules')}</span></label>
    <button className="primary wide" disabled={!valid || save.isPending}>{save.isPending ? t('sending') : t('saveManual')}</button>
  </form>
}
