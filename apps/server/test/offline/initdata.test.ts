import { createHmac } from 'node:crypto'
import { expect, it } from 'vitest'
import { initDataHash, verifyInitData } from '../../src/initdata'
import { createApp } from '../../src/app'
import type { Database } from '../../src/db'

const TOKEN = '123456:TEST-token-not-real'
const NOW = Date.parse('2026-11-30T10:00:00Z')
// Builds initData the way Telegram does (documented algorithm), with a fake bot token.
function build(fields: Record<string, string>, token = TOKEN, excludeSignature = false) {
  const params = new URLSearchParams(fields)
  const exclude = excludeSignature ? ['hash', 'signature'] : ['hash']
  params.set('hash', initDataHash(new URLSearchParams(fields).toString(), token, exclude))
  return params.toString()
}
const base = { auth_date: String(NOW / 1000 - 60), query_id: 'AAH', user: JSON.stringify({ id: 710000001, first_name: 'Anna', username: 'anna', language_code: 'uk' }), start_param: 'src_instagram' }

it('accepts valid data and exposes the user, start_param and variant', () => {
  const r = verifyInitData(build(base), TOKEN, NOW, 3600)
  expect(r).toMatchObject({ user: { id: 710000001, firstName: 'Anna', languageCode: 'uk' }, startParam: 'src_instagram', variant: 'hash-only' })
})
it('matches an independent HMAC computation', () => {
  const dcs = Object.entries(base).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => k + '=' + v).join('\n')
  const secret = createHmac('sha256', 'WebAppData').update(TOKEN).digest()
  const hash = createHmac('sha256', secret).update(dcs).digest('hex')
  expect(verifyInitData(new URLSearchParams({ ...base, hash }).toString(), TOKEN, NOW, 3600)).toMatchObject({ variant: 'hash-only' })
})
it('rejects a forged field, a wrong token, an expired and a future auth_date, and empty input', () => {
  const good = build(base)
  expect(verifyInitData(good.replace('Anna', 'Evil'), TOKEN, NOW, 3600)).toBe('bad_hash')
  expect(verifyInitData(good, '999:other', NOW, 3600)).toBe('bad_hash')
  expect(verifyInitData(build({ ...base, auth_date: String(NOW / 1000 - 7200) }), TOKEN, NOW, 3600)).toBe('expired')
  expect(verifyInitData(build({ ...base, auth_date: String(NOW / 1000 + 600) }), TOKEN, NOW, 3600)).toBe('expired')
  expect(verifyInitData('', TOKEN, NOW, 3600)).toBe('missing')
  expect(verifyInitData('auth_date=1&user=x', TOKEN, NOW, 3600)).toBe('missing')
})
it('rejects a broken user payload even with a valid signature', () => {
  expect(verifyInitData(build({ ...base, user: 'not json' }), TOKEN, NOW, 3600)).toBe('bad_user')
  expect(verifyInitData(build({ ...base, user: JSON.stringify({ id: -1, first_name: 'x' }) }), TOKEN, NOW, 3600)).toBe('bad_user')
})
it('the signature field is part of the check string; the excluded variant is diagnostics-only (D-010 confirmed)', () => {
  const withSignature = { ...base, signature: 'abc_DEF-123' }
  const raw = build(withSignature, TOKEN, true)
  expect(verifyInitData(raw, TOKEN, NOW, 3600, true)).toMatchObject({ variant: 'with-signature' })
  expect(verifyInitData(raw, TOKEN, NOW, 3600)).toBe('bad_hash')
  expect(verifyInitData(build(withSignature), TOKEN, NOW, 3600)).toMatchObject({ variant: 'hash-only' })
})
it('drops a start_param with unsafe characters', () => {
  const r = verifyInitData(build({ ...base, start_param: 'a b;c' }), TOKEN, NOW, 3600)
  expect(r).toMatchObject({ startParam: undefined })
})

const fake = {
  transaction: () => ({ execute: (fn: (db: Database) => Promise<unknown>) => fn(fake) }),
  selectFrom: () => ({ select: () => ({ where: () => ({ executeTakeFirst: async () => undefined }) }) }),
  insertInto: () => ({ values: () => ({ onConflict: () => ({ returning: () => ({
    executeTakeFirstOrThrow: async () => ({ language: 'uk', pending_start_param: null })
  }) }) }) })
} as unknown as Database
it('POST /api/auth/telegram signs a session only for valid data and only when a bot token exists', async () => {
  const env = { NODE_ENV: 'production', LOG_LEVEL: 'silent', TELEGRAM_BOT_TOKEN: TOKEN, OWNER_TELEGRAM_IDS: '710000001', TELEGRAM_INITDATA_MAX_AGE_SEC: '100000000' }
  const app = createApp(fake, { env, clock: () => new Date(NOW) })
  try {
    const bad = await app.inject({ method: 'POST', url: '/api/auth/telegram', payload: { initData: build(base).replace('Anna', 'X') } })
    expect(bad.statusCode).toBe(401)
    expect(bad.json()).toEqual({ error: { code: 'invalid_init_data' } })
    const ok = await app.inject({ method: 'POST', url: '/api/auth/telegram', payload: { initData: build({ ...base, start_param: 'staff_abc' }) } })
    expect(ok.statusCode).toBe(200)
    expect(ok.json()).toMatchObject({ role: 'owner', staffId: null, user: { id: 710000001 }, launch: { kind: 'staff', id: 'abc' } })
    expect((await app.inject({ method: 'POST', url: '/api/auth/dev', payload: { telegramId: 1 } })).statusCode).toBe(404) // dev login stays off
  } finally { await app.close() }
  const noToken = createApp(fake, { env: { NODE_ENV: 'production', LOG_LEVEL: 'silent' } })
  try { expect((await noToken.inject({ method: 'POST', url: '/api/auth/telegram', payload: { initData: 'x' } })).statusCode).toBe(404) } finally { await noToken.close() }
})
