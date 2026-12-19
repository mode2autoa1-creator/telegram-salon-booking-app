// Drives the real HTTP API of the running demo server the way the Mini App does (fictional personas only).
// Needs NODE_ENV=development and ALLOW_DEV_AUTH=1 on the server. Usage: pnpm demo flow  (API address: DEMO_API, set by demo.sh from .env.demo)
import { randomUUID } from 'node:crypto'
// No default on purpose: this script must never reach a non-demo server (it creates fictional bookings).
const base = process.env.DEMO_API
if (!base || !/:3001\//.test(base + '/')) { console.error('Set DEMO_API to the demo server (port 3001); use `pnpm demo flow`'); process.exit(1) }
const OWNER = 90000000003
async function call(token, path, body, method) {
  const res = await fetch(base + path, {
    method: method ?? (body ? 'POST' : 'GET'),
    headers: { 'content-type': 'application/json', ...(token ? { authorization: 'Bearer ' + token } : {}) },
    body: body ? JSON.stringify(body) : undefined
  })
  const text = await res.text()
  const json = text ? JSON.parse(text) : null
  if (!res.ok) throw new Error(`${method ?? (body ? 'POST' : 'GET')} ${path} -> ${res.status} ${text.slice(0, 200)}`)
  return json
}
const login = async id => (await call(null, '/auth/dev', { telegramId: id })).token
const owner = await login(OWNER)
const { services } = await call(owner, '/services')
const byName = n => services.find(s => s.name.uk === n)?.id ?? (() => { throw new Error('no service ' + n) })()
const day = n => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10)

async function firstSlot(token, ids, from, pick = 0, staffId = 'any') {
  const { slots } = await call(token, `/slots?serviceIds=${ids.join(',')}&staffId=${staffId}&from=${from}&to=${from}`)
  if (!slots.length) throw new Error('no slots on ' + from)
  return slots[Math.min(pick, slots.length - 1)]
}
const clients = [
  { tid: 90000010001, name: 'Софія Демо', phone: '+12025550170', language: 'uk', timezone: 'Europe/Kyiv' },
  { tid: 90000010002, name: 'Emma Demo', phone: '+12025550171', language: 'en', timezone: 'Europe/Berlin' },
  { tid: 90000010003, name: 'Катерина Демо', phone: '+12025550172', language: 'uk', timezone: 'Europe/Kyiv' },
  { tid: 90000010004, name: 'Noah Demo', phone: '+12025550173', language: 'en', timezone: 'Europe/Berlin' }
]
async function book(c, ids, d, pick, comment) {
  const token = await login(c.tid)
  const slot = await firstSlot(token, ids, day(d), pick)
  const out = await call(token, '/appointments', {
    serviceIds: ids, staffId: slot.staff.id, startAt: slot.startAt, idempotency_key: randomUUID(),
    name: c.name, phone: c.phone, language: c.language, timezone: c.timezone, consent: true, comment
  })
  return { token, slot, out }
}
const log = (...a) => console.log(...a)
// Owner confirms only what still waits for a decision (auto-confirm may already have done it).
async function settle(id, st) {
  if (st === 'pending' || st === 'held') { await call(owner, `/appointments/${id}/transition`, { action: 'confirm', expectedStatus: st }); log('  confirmed by owner') }
}
const status = o => o.status ?? o.appointment?.status ?? o.receipt?.status

// 1. Manicure + gel polish, any master; owner confirms.
const a = await book(clients[0], [byName('Манікюр'), byName('Покриття гель-лаком')], 2, 1, 'Буду вчасно')
log('1 booked', status(a.out)); await settle(a.out.id, status(a.out))
// 2. Brow correction (only Lina).
const b = await book(clients[1], [byName('Корекція брів')], 3, 0)
log('2 booked', status(b.out)); await settle(b.out.id, status(b.out))
// 3. Lash lift with prepayment: hold, client says "I paid", owner confirms the payment.
const c = await book(clients[2], [byName('Ламінування вій')], 4, 1)
log('3 booked', status(c.out))
await call(c.token, `/appointments/${c.out.id}/claim-payment`, { expectedStatus: status(c.out) }); log('3 payment claimed')
const cs = await call(owner, '/schedule?from=' + day(0) + '&to=' + day(30))
const cur = cs.appointments.find(x => x.id === c.out.id)
log('  status before decision:', cur.status, cur.paymentStatus); await settle(c.out.id, cur.status)
// 4. Pedicure booked, then moved to another time by the client.
const d = await book(clients[3], [byName('Педикюр')], 5, 0)
log('4 booked', status(d.out))
const dstatus = (await call(d.token, '/appointments/mine?scope=upcoming')).appointments.find(x => x.id === d.out.id).status
const later = await firstSlot(d.token, [byName('Педикюр')], day(7), 1, d.slot.staff.id)
await call(d.token, `/appointments/${d.out.id}/reschedule`, { startAt: later.startAt, expectedStatus: dstatus }); log('4 rescheduled')
await settle(d.out.id, (await call(d.token, '/appointments/mine?scope=upcoming')).appointments.find(x => x.id === d.out.id).status)
// 5. A booking the client cancels.
const e = await book(clients[0], [byName('Фарбування брів')], 7, 0)
await call(e.token, `/appointments/${e.out.id}/cancel`, { reason: 'Змінились плани', expectedStatus: status(e.out) }); log('5 cancelled by client')
// 6. Manual bookings from other channels (owner).
const { staff } = await call(owner, '/staff?serviceIds=' + byName('Манікюр'))
const mira = staff[0].id
const m1 = await firstSlot(owner, [byName('Манікюр')], day(8), 2, mira)
await call(owner, '/appointments/manual', { staffId: mira, startAt: m1.startAt, serviceIds: [byName('Манікюр')], phone: '+12025550180', name: 'Ліліана Демо', channel: 'instagram' }); log('6 manual instagram')
const m2 = await firstSlot(owner, [byName('Педикюр')], day(9), 0, mira)
await call(owner, '/appointments/manual', { staffId: mira, startAt: m2.startAt, serviceIds: [byName('Педикюр')], phone: '+12025550181', name: 'Marta Demo', channel: 'phone' }); log('6 manual phone')
