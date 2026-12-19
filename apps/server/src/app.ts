import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import Fastify, { LogController, type FastifyRequest } from 'fastify'
import rateLimit from '@fastify/rate-limit'
import { ZodError, z } from 'zod'
import { bookingSchema, devLogin, parseStartParam, staffQuery, slotsQuery } from '@app/shared'
import { book, InvalidLanguage, SlotTaken } from './booking'
import { verifyInitData } from './initdata'
import { availability, catalog, configuration, eligibleStaff } from './availability'
import { ApiError, requireTeam, resolveRole, type Principal } from './access'
import { blockInput, cancelInput, changeInput, idParams, manualInput, moveInput, mineQuery, scheduleQuery } from './core-contracts'
import { reschedule, transition } from './lifecycle'
import { manualBooking } from './manual'
import { addTimeOff, removeTimeOff } from './timeoff'
import { mineWithDeposit, schedule } from './views'
import { LogNotifier, TelegramNotifier, type Notifier } from './notifier'
import type { Database } from './db'
import { mountTelegram, telegramBot, telegramDelivery } from './bot/telegram'
import { bookingCallback } from './bot/callbacks'
import { botData } from './bot/data'
import { issueStaffInvite, redeemStaffInvite } from './bot/invites'
import { clientDetail, clientQuery, listClients, notesInput, updateClientNotes } from './admin-clients'
import { listServices, newService, replaceServiceStaff, saveService, servicePatch, serviceStaff } from './admin-services'
import { getWorkingHours, listStaff, listTimeOff, replaceWorkingHours, staffPatch, timeOffQuery, updateStaff, workingHoursInput } from './admin-staff'
import { getSettings, settingsPatch, updateSettings } from './admin-settings'
import { stats, statsQuery } from './admin-stats'
import { upsertTelegramProfile } from './bot/profile'
import { ledgerStatus } from './ledger-status'
import { anonymizeClient, confirmDeletion, exportClient } from './client-privacy'

export function createApp(db: Database, options: {
  env?: NodeJS.ProcessEnv; clock?: () => Date; notifier?: Notifier; ledgerStartupError?: () => string | null
} = {}) {
  const env = options.env ?? process.env
  const clock = options.clock ?? (() => new Date())
  const dev = env.NODE_ENV === 'development' && env.ALLOW_DEV_AUTH === '1'
  const secret = randomBytes(32)
  const sign = (s: string) => createHmac('sha256', secret).update(s).digest('base64url')
  const app = Fastify({
    logger: env.LOG_LEVEL === 'silent' ? false : {
      level: env.LOG_LEVEL ?? 'info',
      redact: ['name', 'phone', 'req.headers.authorization']
    }, logController: new LogController({ disableRequestLogging: true })
  })
  const botToken = env.TELEGRAM_BOT_TOKEN
  const logNotifier = new LogNotifier(app.log)
  const bot = botToken ? telegramBot(botData(db, clock, env.OWNER_TELEGRAM_IDS), botToken, env,
    bookingCallback(db, clock, env.OWNER_TELEGRAM_IDS, event => notifier.changed(event))) : undefined
  const deliver = bot ? telegramDelivery(bot) : logNotifier.deliver
  const notifier: Notifier = options.notifier ?? (bot ? new TelegramNotifier(db, deliver, app.log, true) : logNotifier)
  app.decorate('workerDelivery', deliver)
  app.decorate('bookingNotifier', notifier)
  app.addHook('onClose', async () => { await notifier.flush?.() })
  app.register(rateLimit, { max: Number(env.RATE_LIMIT_MAX ?? 120), timeWindow: Number(env.RATE_LIMIT_WINDOW_SEC ?? 60) * 1000 })
  app.setNotFoundHandler((_req, res) => res.code(404).send({ error: { code: 'not_found' } }))
  app.setErrorHandler((err, req, res) => {
    if (err instanceof ZodError || err instanceof InvalidLanguage) return res.code(400).send({ error: { code: 'invalid_request' } })
    if (err instanceof SlotTaken) return res.code(409).send({ error: { code: 'slot_taken', slots: err.slots } })
    if (err instanceof ApiError) return res.code(err.status).send({ error: { code: err.message, ...err.details } })
    const pg = (err as { code?: string }).code
    // 55P03 row is being changed by someone else right now; 40001/40P01 serialization; 23P01 exclusion constraint
    if (pg === '55P03' || pg === '40001' || pg === '40P01') return res.code(409).send({ error: { code: 'conflict' } })
    if (pg === '23P01') return res.code(409).send({ error: { code: 'slot_taken', slots: [] } })
    const status = (err as { statusCode?: number }).statusCode ?? 500
    if (status >= 500) req.log.error({ requestId: req.id }, 'Request failed')
    return res.code(status).send({ error: { code: status === 429 ? 'rate_limited' : status >= 500 ? 'internal_error' : 'invalid_request' } })
  })
  const issue = (telegramId: number) => {
    const payload = telegramId + '.' + (+clock() + Number(env.SESSION_TTL_MIN ?? 60) * 60000)
    return payload + '.' + sign(payload)
  }
  if (dev) app.post('/api/auth/dev', async req => ({ token: issue(devLogin.parse(req.body).telegramId) }))
  // Real Telegram login: the raw initData string is verified with the bot token (HMAC), then a short session is issued.
  if (bot && env.WORKERS_MODE !== 'only') mountTelegram(app, bot, env)
  if (botToken) app.post('/api/auth/telegram', async req => {
    const { initData } = z.object({ initData: z.string().min(1).max(4096) }).parse(req.body)
    const data = verifyInitData(initData, botToken, +clock(), Number(env.TELEGRAM_INITDATA_MAX_AGE_SEC ?? 3600))
    if (typeof data === 'string') throw new ApiError(401, 'invalid_init_data')
    const param = parseStartParam(data.startParam)
    const result = await db.transaction().execute(async tx => {
      if (data.startParam?.startsWith('invite_')) {
        const error = await redeemStaffInvite(tx, data.user.id, param?.id ?? '', clock())
        if (error) return error
      }
      const profile = await upsertTelegramProfile(tx, data.user, param?.kind === 'src' ? data.startParam : undefined)
      const user = await resolveRole(tx, data.user.id, env.OWNER_TELEGRAM_IDS)
      return { profile, user }
    })
    if (result instanceof ApiError) throw result
    const launch = param?.kind === 'staff' || param?.kind === 'service' ? param : null
    return { token: issue(data.user.id), role: result.user.role, staffId: result.user.staffId,
      user: { id: data.user.id, firstName: data.user.firstName, language: data.user.languageCode ?? null,
        preferredLanguage: result.profile.language },
      launch, startParam: param?.kind === 'invite' ? null : data.startParam ?? result.profile.pending_start_param }
  })
  app.register(async api => {
    api.decorateRequest('telegramId', 0)
    api.decorateRequest('cached', null as unknown as Principal)
    // The role is recomputed from the verified Telegram ID on every request (never read from the token),
    // lazily, so malformed input is rejected before any database access.
    const who = async (req: FastifyRequest) => req.cached ??= await resolveRole(db, req.telegramId, env.OWNER_TELEGRAM_IDS)
    api.addHook('onRequest', async (req, res) => {
      const token = req.headers.authorization?.match(/^Bearer (\d+)\.(\d+)\.([a-zA-Z0-9_-]{43})$/)
      if (!token || Number(token[2]) <= +clock() ||
        !timingSafeEqual(Buffer.from(sign(token[1] + '.' + token[2])), Buffer.from(token[3]!))) {
        return res.code(401).send({ error: { code: 'unauthorized' } })
      }
      req.telegramId = Number(token[1])
    })
    const done = (change: { id: string; status: string; action: string; language: string; reason?: string }) => {
      notifier.changed({ ...change, status: change.status as never })
      return change
    }
    api.get('/me', async req => { const user = await who(req); return { role: user.role, staffId: user.staffId } })
    api.get('/me/export', async (req, res) => {
      res.header('Cache-Control', 'no-store')
      return exportClient(db, req.telegramId)
    })
    api.post('/me/delete', async (req, res) => {
      res.header('Cache-Control', 'no-store')
      confirmDeletion.parse(req.body)
      await anonymizeClient(db, req.telegramId, clock())
      return res.code(204).send()
    })
    api.get('/services', () => catalog(db))
    api.get('/clients', async req => {
      const input = clientQuery.parse(req.query)
      return listClients(db, await who(req), input)
    })
    api.get('/clients/:id', async req => {
      const { id } = idParams.parse(req.params)
      return clientDetail(db, await who(req), id)
    })
    api.patch('/clients/:id', async req => {
      const { id } = idParams.parse(req.params)
      const { notes } = notesInput.parse(req.body)
      return { client: await updateClientNotes(db, await who(req), id, notes, clock()) }
    })

    api.get('/admin/services', async req => listServices(db, await who(req)))
    api.post('/admin/services', async (req, res) => {
      const input = newService.parse(req.body)
      return res.code(201).send(await saveService(db, await who(req), input, clock()))
    })
    api.patch('/admin/services/:id', async req => {
      const { id } = idParams.parse(req.params)
      const input = servicePatch.parse(req.body)
      return saveService(db, await who(req), input, clock(), id)
    })
    api.put('/admin/services/:id/staff', async req => {
      const { id } = idParams.parse(req.params)
      const input = serviceStaff.parse(req.body)
      return replaceServiceStaff(db, await who(req), id, input, clock())
    })
    api.get('/admin/ledger-status', async (req, res) => {
      res.header('Cache-Control', 'no-store')
      return ledgerStatus(db, await who(req), env, options.ledgerStartupError?.() ?? null)
    })
    api.get('/admin/settings', async (req, res) => {
      res.header('Cache-Control', 'no-store')
      return getSettings(db, await who(req))
    })
    api.patch('/admin/settings', async (req, res) => {
      res.header('Cache-Control', 'no-store')
      const input = settingsPatch.parse(req.body)
      return updateSettings(db, await who(req), input, clock())
    })
    api.get('/admin/staff', async req => listStaff(db, await who(req), clock()))
    api.patch('/admin/staff/:id', async req => {
      const { id } = idParams.parse(req.params)
      const input = staffPatch.parse(req.body)
      return updateStaff(db, await who(req), id, input, clock())
    })
    api.get('/staff/:id/working-hours', async req => {
      const { id } = idParams.parse(req.params)
      return getWorkingHours(db, await who(req), id)
    })
    api.put('/staff/:id/working-hours', async req => {
      const { id } = idParams.parse(req.params)
      const input = workingHoursInput.parse(req.body)
      return replaceWorkingHours(db, await who(req), id, input, clock())
    })
    api.get('/time-off', async req => {
      const input = timeOffQuery.parse(req.query)
      return listTimeOff(db, await who(req), input)
    })
    api.post('/staff/:id/invite', async (req, res) => {
      const { id } = idParams.parse(req.params)
      return res.code(201).send(await issueStaffInvite(db, await who(req), id, env, clock()))
    })
    api.get('/staff', async req => ({ staff: await eligibleStaff(db, staffQuery.parse(req.query).serviceIds) }))
    api.get('/slots', async req => {
      const query = slotsQuery.parse(req.query)
      const { slots } = await availability(db, query.serviceIds, query.staffId, query, clock())
      return { slots }
    })
    api.post('/appointments', async (req, res) => {
      const input = bookingSchema.parse(req.body)
      const result = await book(db, req.telegramId, input, clock)
      if (result.created) notifier.created(result.receipt, input.language)
      return res.code(result.created ? 201 : 200).send(result.receipt)
    })
    // Manual booking from any channel (Instagram, phone, walk-in): holds the slot exactly like a Mini App booking.
    api.post('/appointments/manual', async (req, res) => {
      const user = await who(req)
      requireTeam(user)
      const input = manualInput.parse(req.body)
      const result = await manualBooking(db, user, input, clock())
      notifier.created(result.receipt, result.language)
      return res.code(201).send(result.receipt)
    })
    api.get('/appointments/mine', async (req, res) => {
      res.header('Cache-Control', 'no-store')
      const { scope } = mineQuery.parse(req.query)
      return { appointments: await mineWithDeposit(db, await who(req), scope, clock()) }
    })
    api.get('/stats', async req => {
      const input = statsQuery.parse(req.query)
      return stats(db, await who(req), input)
    })
    api.get('/schedule', async req => {
      const range = scheduleQuery.parse(req.query)
      const { business } = await configuration(db)
      return { appointments: await schedule(db, await who(req), range, business.timezone) }
    })
    api.post('/appointments/:id/transition', async req => {
      const { id } = idParams.parse(req.params)
      const body = changeInput.parse(req.body)
      return done(await transition(db, await who(req), id, body.action, clock(), body.reason, body.expectedStatus))
    })
    api.post('/appointments/:id/cancel', async req => {
      const { id } = idParams.parse(req.params)
      const body = cancelInput.parse(req.body ?? {})
      const user = await who(req)
      return done(await transition(db, user, id, user.role === 'client' ? 'client_cancel' : 'cancel', clock(), body.reason, body.expectedStatus))
    })
    api.post('/appointments/:id/claim-payment', async req => {
      const { id } = idParams.parse(req.params)
      return done(await transition(db, await who(req), id, 'claim', clock()))
    })
    api.post('/appointments/:id/reschedule', async req => {
      const { id } = idParams.parse(req.params)
      const body = moveInput.parse(req.body)
      return done(await reschedule(db, await who(req), id, new Date(body.startAt), clock(), body.expectedStatus))
    })
    api.post('/time-off', async (req, res) => {
      const input = blockInput.parse(req.body)
      return res.code(201).send(await addTimeOff(db, await who(req), input, clock()))
    })
    api.delete('/time-off/:id', async (req, res) => {
      const { id } = idParams.parse(req.params)
      await removeTimeOff(db, await who(req), id, clock())
      return res.code(204).send()
    })
  }, { prefix: '/api' })
  return app
}
declare module 'fastify' { interface FastifyRequest { telegramId: number; cached: Principal | null } }
