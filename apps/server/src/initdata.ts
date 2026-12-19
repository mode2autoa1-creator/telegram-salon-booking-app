import { createHmac, timingSafeEqual } from 'node:crypto'

/** https://core.telegram.org/bots/webapps#validating-data-received-via-the-mini-app */
export interface TelegramUser { id: number; firstName: string; lastName?: string; username?: string; languageCode?: string }
export interface InitData { user: TelegramUser; authDate: number; startParam?: string; variant: 'hash-only' | 'with-signature' }
export type InitDataFailure = 'missing' | 'bad_hash' | 'expired' | 'bad_user'

const safeEqual = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b))

/** hex(HMAC_SHA256(HMAC_SHA256("WebAppData", token), data_check_string)) for the given exclusions. */
export function initDataHash(raw: string, botToken: string, exclude: string[]): string {
  const params = new URLSearchParams(raw)
  const lines = [...params.entries()].filter(([k]) => !exclude.includes(k)).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([k, v]) => k + '=' + v)
  const secret = createHmac('sha256', 'WebAppData').update(botToken).digest()
  return createHmac('sha256', secret).update(lines.join('\n')).digest('hex')
}

/**
 * Verifies the raw `Telegram.WebApp.initData` string. Confirmed on real Telegram data (D-010, 2026-11-30): the `signature`
 * field is present and the HMAC is computed over all fields except `hash`. `allowSignatureVariant` (off by default) also
 * accepts the variant that excludes `signature`; it exists only for diagnostics with `pnpm tg:check-initdata`.
 */
export function verifyInitData(raw: string, botToken: string, now: number, maxAgeSec: number, allowSignatureVariant = false): InitData | InitDataFailure {
  if (!raw || !botToken) return 'missing'
  const params = new URLSearchParams(raw)
  const hash = params.get('hash')
  if (!hash) return 'missing'
  const plain = initDataHash(raw, botToken, ['hash'])
  const signed = allowSignatureVariant && params.has('signature') ? initDataHash(raw, botToken, ['hash', 'signature']) : undefined
  const variant = plain && safeEqual(plain, hash) ? 'hash-only' : signed && safeEqual(signed, hash) ? 'with-signature' : undefined
  if (!variant) return 'bad_hash'
  const authDate = Number(params.get('auth_date'))
  if (!Number.isInteger(authDate) || authDate <= 0 || now / 1000 - authDate > maxAgeSec || authDate - now / 1000 > 60) return 'expired'
  try {
    const user = JSON.parse(params.get('user') ?? '')
    if (!Number.isSafeInteger(user.id) || user.id <= 0 || typeof user.first_name !== 'string') return 'bad_user'
    const start = params.get('start_param') ?? undefined
    return { user: { id: user.id, firstName: user.first_name,
      ...(typeof user.last_name === 'string' ? { lastName: user.last_name } : {}),
      username: typeof user.username === 'string' ? user.username : undefined,
      languageCode: typeof user.language_code === 'string' ? user.language_code : undefined },
      authDate, startParam: start && /^[A-Za-z0-9_-]{1,64}$/.test(start) ? start : undefined, variant }
  } catch { return 'bad_user' }
}
