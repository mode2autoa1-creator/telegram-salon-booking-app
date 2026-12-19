import pg from 'pg'
import { database } from './db'
import { createApp } from './app'
import { loadEnvironment } from './config'
import { syncNext, type LedgerSink } from './ledger'
import { createLedgerSink, ledgerConfig } from './ledger-config'
import { safeLedgerError } from './ledger-errors'
import type { DeliverMessage, Notifier } from './notifier'
import { sweepExpired } from './workers'
import { sendDigests } from './digest'
import { sendNextStaffNotification } from './staff-notifications'
import { sendNextReminder } from './reminders'

const db = database(new pg.Pool({ connectionString: loadEnvironment() }))
const env = process.env
let ledgerStartupError: string | null = null
const app = createApp(db, { ledgerStartupError: () => ledgerStartupError })
const notifier = app.getDecorator<Notifier>('bookingNotifier')
let timer: NodeJS.Timeout | undefined
let sweepTimer: NodeJS.Timeout | undefined
let sweeping: Promise<void> | undefined
let closing = false
let running: Promise<void> | undefined
let reminderTimer: NodeJS.Timeout | undefined
let reminding: Promise<void> | undefined
const mode = env.WORKERS_MODE ?? 'inline'
if (!['inline', 'only', 'off'].includes(mode)) throw new Error('Invalid WORKERS_MODE')
if (mode !== 'off') {
  const deliver = app.getDecorator<DeliverMessage>('workerDelivery')
  const paymentRepeatMin = Number(env.PAYMENT_REMINDER_MIN ?? 60)
  if (!Number.isFinite(paymentRepeatMin) || paymentRepeatMin <= 0) throw new Error('Invalid PAYMENT_REMINDER_MIN')
  const reminderPollSec = Number(env.REMINDER_POLL_SEC ?? 45)
  if (!Number.isFinite(reminderPollSec) || reminderPollSec <= 0) throw new Error('Invalid REMINDER_POLL_SEC')
  let sink: LedgerSink | undefined
  try { sink = await createLedgerSink(ledgerConfig(env)) }
  catch (error) {
    ledgerStartupError = safeLedgerError(error)
    app.log.error(ledgerStartupError)
  }
  const poll = async () => {
    if (!sink) return
    try {
      while (!closing && await syncNext(db, sink, env.LEDGER_MASK_PHONES === '1')) { /* drain due jobs */ }
    } catch {
      app.log.error('Ledger poll failed')
    }
    if (!closing) timer = setTimeout(() => { running = poll() }, Number(env.LEDGER_SYNC_POLL_SEC ?? 30) * 1000)
  }
  const sweep = async () => {
    try { await sweepExpired(db, notifier, new Date()) } catch { app.log.error('Expiry sweep failed') }
    if (!closing) sweepTimer = setTimeout(() => { sweeping = sweep() }, Number(env.HOLD_SWEEP_POLL_SEC ?? 30) * 1000)
  }
  const remind = async () => {
    try {
      while (!closing) {
        const reminder = await sendNextReminder(db, deliver, () => new Date(), env.PUBLIC_BASE_URL)
        const staff = await sendNextStaffNotification(db, deliver, () => new Date(), paymentRepeatMin)
        if (!reminder && !staff) break
      }
    } catch { app.log.error('Reminder poll failed') }
    if (!closing) {
      try { await sendDigests(db, deliver, new Date(), env.DIGEST_SKIP_EMPTY === '1') }
      catch { app.log.error('Digest poll failed') }
    }
    if (!closing) reminderTimer = setTimeout(() => { reminding = remind() }, reminderPollSec * 1000)
  }
  app.addHook('onReady', async () => { running = poll(); sweeping = sweep(); reminding = remind() })
}
app.addHook('onClose', async () => {
  closing = true
  clearTimeout(timer); clearTimeout(sweepTimer)
  clearTimeout(reminderTimer)
  await running; await sweeping; await reminding
  await notifier.flush?.()
  await db.destroy()
})
process.once('SIGTERM', () => void app.close())
process.once('SIGINT', () => void app.close())
if (mode === 'only') await app.ready()
else await app.listen({ host: env.SERVER_HOST ?? '127.0.0.1', port: Number(env.SERVER_PORT ?? 3000) })
