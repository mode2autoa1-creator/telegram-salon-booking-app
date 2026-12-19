// Local-only helper: checks which initData verification variant matches real data from Telegram.
// Usage:  pnpm tg:check-initdata   (paste the raw initData string, then Ctrl-D). Nothing is logged or saved.
import { loadEnvironment } from '../src/config'
import { initDataHash, verifyInitData } from '../src/initdata'

if (process.env.NODE_ENV && process.env.NODE_ENV !== 'development') { console.error('Refusing to run outside development.'); process.exit(1) }
try { loadEnvironment() } catch { /* DATABASE_URL is not needed here; the .env file is loaded anyway */ }
const token = process.env.TELEGRAM_BOT_TOKEN
if (!token) { console.error('TELEGRAM_BOT_TOKEN is empty in .env'); process.exit(1) }
let raw = ''
for await (const chunk of process.stdin) raw += chunk
raw = raw.trim()
const params = new URLSearchParams(raw)
const hash = params.get('hash') ?? ''
const variants = [['hash excluded only', ['hash']], ['hash and signature excluded', ['hash', 'signature']]] as const
for (const [name, exclude] of variants) console.log((initDataHash(raw, token, [...exclude]) === hash ? 'MATCH   ' : 'no match') + '  ' + name)
const result = verifyInitData(raw, token, Date.now(), 86400 * 365)
if (typeof result === 'string') console.log('verification:', result)
else console.log('verification: ok, variant =', result.variant, '| user id =', result.user.id, '| age (s) =', Math.round(Date.now() / 1000 - result.authDate), '| start_param =', result.startParam ?? '-')
console.log('has signature field:', params.has('signature'))
