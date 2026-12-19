import { expect, it, vi } from 'vitest'
import pg from 'pg'
import { createApp } from '../../src/app'
import { database, type Database } from '../../src/db'
function app(flags: NodeJS.ProcessEnv = {}) {
  const db = database(new pg.Pool())
  const server = createApp(db, { env: { LOG_LEVEL: 'silent', ...flags } })
  server.addHook('onClose', async () => db.destroy())
  return server
}
it.each([{}, { NODE_ENV: 'development' }, { ALLOW_DEV_AUTH: '1' }, { NODE_ENV: 'production', ALLOW_DEV_AUTH: '1' },
{ NODE_ENV: 'development', ALLOW_DEV_AUTH: '0' }])('omits the login route for %o', async flags => {
  const server = app(flags)
  try {
    expect((await server.inject({ method: 'POST', url: '/api/auth/dev', payload: { telegramId: 1 } })).statusCode).toBe(404)
    expect((await server.inject('/api/services')).statusCode).toBe(401)
  } finally { await server.close() }
})
it('enforces a signed session on the other routes and validates input before database access', async () => {
  const server = app({ NODE_ENV: 'development', ALLOW_DEV_AUTH: '1' })
  try {
    const response = await server.inject({ method: 'POST', url: '/api/auth/dev', payload: { telegramId: 17 } })
    expect(response.statusCode).toBe(200)
    const token: string = response.json().token
    const query = (t: string) => server.inject({ url: '/api/staff', headers: { authorization: 'Bearer ' + t } })
    expect((await query(token.replace(/^17/, '18'))).statusCode).toBe(401)
    expect((await query(token)).json()).toEqual({ error: { code: 'invalid_request' } })
  } finally { await server.close() }
})

it('requires sessions and validates admin and privacy requests before touching the database', async () => {
  const dbAccess = vi.fn(() => { throw new Error('unexpected database access') })
  const server = createApp(new Proxy({} as Database, { get: dbAccess }), {
    env: { LOG_LEVEL: 'silent', NODE_ENV: 'development', ALLOW_DEV_AUTH: '1' }
  })
  const id = '00000000-0000-4000-8000-000000000001'
  const cases = [
    ['POST', '/me/delete', { confirm: false }],
    ['POST', '/me/delete', { confirm: true, clientId: id }],
    ['POST', '/me/delete'],
    ['GET', '/clients?limit=101'],
    ['GET', '/clients/not-an-id'],
    ['PATCH', '/clients/' + id, { notes: 'a'.repeat(2001) }],
    ['POST', '/admin/services', { name: { uk: 'Name' }, duration_min: 1, price_amount: 100, deposit_type: 'percent', deposit_value: 101 }],
    ['PATCH', '/admin/services/' + id, { deposit_type: 'none', deposit_value: 10 }],
    ['PUT', '/admin/services/' + id + '/staff', [{ staffId: id }, { staffId: id }]],
    ['PATCH', '/admin/staff/' + id, { timezone: 'Europe/Unknown' }],
    ['GET', '/staff/not-an-id/working-hours'],
    ['PUT', '/staff/' + id + '/working-hours', [{ weekday: 2, start: '10:00', end: '09:00' }]],
    ['PUT', '/staff/' + id + '/working-hours', [{ weekday: 2, start: '10:00', end: '12:00' }, { weekday: 2, start: '11:00', end: '13:00' }]],
    ['GET', '/time-off?from=2026-12-03&to=2026-12-02&staffId=' + id],
    ['GET', '/time-off?from=2026-12-02T10:00:00Z&to=2026-12-02T10:00:00Z&staffId=' + id],
    ['PATCH', '/admin/settings', { business: { enabled_languages: ['uk'], default_language: 'en' } }],
    ['PATCH', '/admin/settings', { business: { enabled_languages: ['unavailable'] } }],
    ['PATCH', '/admin/settings', { settings: { slot_step_min: 0 } }],
    ['PATCH', '/admin/settings', { settings: { reminder_offsets_min: [60, 60] } }],
    ['PATCH', '/admin/settings', { settings: { deposit_link: 'javascript:alert(1)' } }],
    ['GET', '/stats?from=2026-02-30&to=2026-03-01'],
    ['GET', '/stats?from=2026-01-01&to=2027-01-02'],
    ['GET', '/appointments/mine?scope=all']
  ] as const
  try {
    const { token } = (await server.inject({ method: 'POST', url: '/api/auth/dev', payload: { telegramId: 17 } })).json()
    for (const [method, path, payload] of cases) {
      const url = '/api' + path
      const options = { method, url, payload: payload === undefined ? undefined : JSON.stringify(payload),
        headers: payload === undefined ? {} : { 'content-type': 'application/json' } }
      expect((await server.inject(options)).statusCode, method + ' ' + path).toBe(401)
      const authorized = await server.inject({ ...options, headers: { ...options.headers, authorization: 'Bearer ' + token } })
      expect(authorized.statusCode, method + ' ' + path).toBe(400)
    }
    for (const path of ['/admin/services', '/admin/staff', '/admin/settings', '/me/export'])
      expect((await server.inject('/api' + path)).statusCode).toBe(401)
    expect(dbAccess).not.toHaveBeenCalled()
  } finally { await server.close() }
})
