import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { CalendarClock, CalendarX, Check, Clock, Repeat, TriangleAlert, X } from 'lucide-react'
import type { Labels, Slot } from '@app/shared'
import { DateTime } from 'luxon'
import { api, ApiError } from './api'
import { haptic } from './platform'
import { Avatar, money } from './Summary'
import { DayTimes } from './Times'

export interface AppointmentView {
  id: string; status: string; startAt: string; endAt: string; bufferMin: number
  staff: { id: string; name: Labels; timezone: string }
  segments: { serviceId: string | null; name: Labels; durationMin: number; price: number }[]
  priceTotal: number; currency: string; depositRequired: number; paymentStatus: string; holdExpiresAt: string | null
  depositRequisites?: string | null; depositLink?: string | null; clientConfirmedAt?: string | null
  source?: string; channel?: string; comment?: string | null; cancelReason?: string | null
  client?: { id: string; name: string; phone: string; telegramId: string | null; noShowCount: number; botBlocked: boolean }
}
const activeStatuses = ['held', 'pending', 'confirmed']

/** "My bookings": upcoming and past visits with cancel, reschedule and "I paid". */
export function Mine({ label, horizon, onBookAgain }: { label: (n: Labels) => string; horizon: number; onBookAgain: (serviceIds: string[]) => void }) {
  const { t, i18n } = useTranslation()
  const cache = useQueryClient()
  const [scope, setScope] = useState<'upcoming' | 'past'>('upcoming')
  const [asking, setAsking] = useState<string>() // booking id awaiting cancel confirmation
  const [moving, setMoving] = useState<AppointmentView>()
  const [date, setDate] = useState('')
  const [notice, setNotice] = useState<{ kind: 'ok' | 'warn' | 'err'; text: string; link?: string }>()
  const list = useQuery({ queryKey: ['mine', scope], queryFn: () => api<{ appointments: AppointmentView[] }>('/appointments/mine?scope=' + scope) })
  const refresh = () => { void cache.invalidateQueries({ queryKey: ['mine'] }); void cache.invalidateQueries({ queryKey: ['slots'] }); void cache.invalidateQueries({ queryKey: ['move'] }) }
  const fail = (e: unknown) => {
    haptic.warn(); setAsking(undefined)
    if (e instanceof ApiError && e.code === 'cancel_window_closed') {
      const contact = e.details.contact as { name?: Labels; url?: string } | undefined
      setNotice({ kind: 'warn', text: t('windowClosed'), link: contact?.url })
    } else if (e instanceof ApiError && (e.code === 'slot_taken' || e.code === 'conflict')) setNotice({ kind: 'warn', text: t('taken') })
    else setNotice({ kind: 'err', text: t('submitError') })
    refresh()
  }
  const cancel = useMutation({ mutationFn: (id: string) => api('/appointments/' + id + '/cancel', {}), onError: fail,
    onSuccess: () => { haptic.ok(); setAsking(undefined); setNotice({ kind: 'ok', text: t('cancelled') }); refresh() } })
  const claim = useMutation({ mutationFn: (id: string) => api('/appointments/' + id + '/claim-payment', undefined, true), onError: fail,
    onSuccess: () => { haptic.ok(); setNotice({ kind: 'ok', text: t('paidSent') }); refresh() } })
  const move = useMutation({ mutationFn: (v: { id: string; startAt: string }) => api('/appointments/' + v.id + '/reschedule', { startAt: v.startAt }),
    onError: e => { fail(e); setMoving(undefined) },
    onSuccess: () => { haptic.ok(); setMoving(undefined); setNotice({ kind: 'ok', text: t('moved') }); refresh() } })

  const zone = moving?.staff.timezone ?? 'UTC'
  const serviceIds = moving?.segments.map(s => s.serviceId) ?? []
  const movable = (v: AppointmentView) => v.segments.every(s => s.serviceId)
  const slots = useQuery({
    queryKey: ['move', moving?.id], enabled: !!moving && movable(moving),
    queryFn: () => {
      const from = DateTime.now().setZone(zone).startOf('day')
      return api<{ slots: Slot[] }>('/slots?' + new URLSearchParams({ serviceIds: serviceIds.join(','), staffId: moving!.staff.id,
        from: from.toISODate()!, to: from.plus({ days: horizon }).toISODate()! }))
    }
  })
  const when = (v: AppointmentView) => new Intl.DateTimeFormat(i18n.language, { weekday: 'short', day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit', timeZone: v.staff.timezone }).format(new Date(v.startAt))

  if (moving) return <>
    <h1>{t('moveTitle')}</h1>
    <p className="sub-note">{when(moving)} · {moving.segments.map(s => label(s.name)).join(' + ')}</p>
    {movable(moving) ? <DayTimes slots={slots.data?.slots.filter(s => s.startAt !== moving.startAt)} loading={slots.isPending} failed={slots.isError} retry={() => void slots.refetch()}
      zone={zone} horizon={horizon} date={date} onDate={setDate} onPick={s => move.mutate({ id: moving.id, startAt: s.startAt })} />
      : <div className="alert"><TriangleAlert size={20} /><span>{t('windowClosed')}</span></div>}
    <div className="actions"><button type="button" className="secondary" onClick={() => setMoving(undefined)}>{t('back')}</button></div>
  </>

  return <>
    <h1>{t('mine')}</h1>
    <div className="seg" role="tablist">{(['upcoming', 'past'] as const).map(s => <button key={s} type="button" role="tab" aria-selected={scope === s}
      onClick={() => { setScope(s); setNotice(undefined); setAsking(undefined) }}>{t(s)}</button>)}</div>
    {notice && <div role="alert" className={'alert' + (notice.kind === 'err' ? ' err' : notice.kind === 'ok' ? ' okay' : '')}>{notice.kind === 'ok' ? <Check size={20} /> : <TriangleAlert size={20} />}
      <span>{notice.text}{notice.link && <> <a href={notice.link}>{t('contactMaster')}</a></>}</span></div>}
    {list.isPending && <div className="cards" role="status" aria-busy="true"><div className="skeleton card" /><div className="skeleton card" /></div>}
    {list.isError && <div role="alert" className="alert err"><TriangleAlert size={20} /><span>{t('error')}</span><button type="button" onClick={() => void list.refetch()}>{t('retry')}</button></div>}
    {list.data && !list.data.appointments.length && <div className="empty"><span className="tile" aria-hidden="true"><CalendarX size={26} /></span><p>{t(scope === 'upcoming' ? 'noUpcoming' : 'noPast')}</p></div>}
    <div className="cards">{list.data?.appointments.map((v, i) => {
      const master = label(v.staff.name), isActive = activeStatuses.includes(v.status)
      return <article className="visit" key={v.id} style={{ animationDelay: i * 40 + 'ms' }}>
        <div className="head"><Avatar name={master} /><div><strong>{master}</strong><span className="when-s num">{when(v)}</span></div>
          <span className={'status ' + v.status}>{t(v.status)}</span></div>
        <p className="svc">{v.segments.map(s => label(s.name)).join(' + ')}</p>
        <div className="meta"><span className="chip num"><Clock size={12} />{t('duration', { n: v.segments.reduce((n, s) => n + s.durationMin, 0) })}</span>
          <span className="chip price num">{money(v.priceTotal, v.currency, i18n.language)}</span></div>
        {v.status === 'held' && v.paymentStatus === 'pending' && v.holdExpiresAt && <p className="hint">{t('payBy', { time: new Intl.DateTimeFormat(i18n.language, { hour: '2-digit', minute: '2-digit', timeZone: v.staff.timezone }).format(new Date(v.holdExpiresAt)) })}</p>}
        {v.status === 'held' && v.paymentStatus === 'claimed' && <p className="hint">{t('paidWait')}</p>}
        {v.status === 'held' && (v.depositRequisites || v.depositLink) && <div className="reqs"><b>{t('payDetails')}</b>
          {v.depositRequisites && <p>{v.depositRequisites}</p>}
          <div className="row">{v.depositRequisites && <button type="button" className="secondary" onClick={() => { void navigator.clipboard?.writeText(v.depositRequisites!); haptic.ok() }}>{t('a_copy')}</button>}
            {v.depositLink && <a className="secondary" href={v.depositLink} target="_blank" rel="noreferrer">{t('payNow')}</a>}</div></div>}
        <div className="row">
          {v.status === 'held' && v.paymentStatus === 'pending' && <button type="button" className="primary" disabled={claim.isPending} onClick={() => claim.mutate(v.id)}>{t('iPaid')}</button>}
          {isActive && asking !== v.id && <>
            <button type="button" className="secondary" onClick={() => { setNotice(undefined); setDate(''); setMoving(v) }}><CalendarClock size={16} />{t('reschedule')}</button>
            <button type="button" className="secondary danger" onClick={() => { setNotice(undefined); setAsking(v.id) }}><X size={16} />{t('cancel')}</button></>}
          {asking === v.id && <div className="confirm"><span>{t('cancelAsk')}</span>
            <button type="button" className="secondary" onClick={() => setAsking(undefined)}>{t('keep')}</button>
            <button type="button" className="primary danger" disabled={cancel.isPending} onClick={() => cancel.mutate(v.id)}>{t('cancelYes')}</button></div>}
          {!isActive && v.segments.every(s => s.serviceId) && <button type="button" className="secondary" onClick={() => onBookAgain(v.segments.map(s => s.serviceId!))}><Repeat size={16} />{t('bookAgain')}</button>}
        </div></article>
    })}</div>
  </>
}
