import Fastify from 'fastify'
import { bookingSchema, parseStartParam } from '@app/shared'
import { expect, it, vi } from 'vitest'
import { ApiError } from '../../src/access'
import { createApp } from '../../src/app'
import type { BookingCallback } from '../../src/bot/callbacks'
import type { BotData } from '../../src/bot/commands'
import { botText } from '../../src/bot/i18n'
import { miniAppLink } from '../../src/bot/links'
import { mountTelegram, telegramBot, telegramDelivery } from '../../src/bot/telegram'
import type { Database } from '../../src/db'
import { TelegramNotifier } from '../../src/notifier'

const token = '123456:test-token'
const publicUrl = 'https://booking.example'
const botUser = { id: 123456, is_bot: true as const, first_name: 'Booking', username: 'booking_bot',
  can_join_groups: true, can_read_all_group_messages: false, supports_inline_queries: false,
  can_connect_to_business: false, has_main_web_app: true, has_topics_enabled: false,
  allows_users_to_create_topics: false, can_manage_bots: false, supports_guest_queries: false }

function fixture(language = 'uk', flags: NodeJS.ProcessEnv = {}, callback?: BookingCallback) {
  const client = { id: 42, is_bot: false, first_name: 'Anna', language_code: language }
  const chat = { id: client.id, type: 'private' as const, first_name: client.first_name }
  const profile = { language }
  const visit = { startAt: '2026-11-30T06:00:00Z', staff: { timezone: 'Europe/Kyiv' },
    segments: [{ name: { uk: 'Манікюр', en: 'Manicure' } }] }
  const data = {
    profile: vi.fn(async () => profile),
    rememberSource: vi.fn(async () => {}),
    setLanguage: vi.fn(async (_id: number, code: string) => { profile.language = code }),
    upcoming: vi.fn(async () => [visit]),
    hasStaff: vi.fn(async () => false),
    today: vi.fn<BotData['today']>(async () => [visit]),
    verifyPhone: vi.fn(async () => {}),
    setBlocked: vi.fn(async () => {})
  } satisfies BotData
  const bot = telegramBot(data, token, { PUBLIC_BASE_URL: publicUrl, ...flags }, callback)
  const sent: Record<string, unknown>[] = []
  bot.api.config.use(async (_prev, method, payload) => {
    if (method === 'getMe') return { ok: true, result: botUser } as never
    if (method !== 'sendMessage') throw new Error('Unexpected API call: ' + method)
    sent.push(payload)
    return { ok: true, result: {} } as never
  })
  let updateId = 0
  const command = (text: string) => bot.handleUpdate({ update_id: ++updateId, message: {
    message_id: updateId, date: 0, chat, from: client, text,
    entities: [{ type: 'bot_command', offset: 0, length: text.split(' ')[0]!.length }]
  } })
  const contact = (userId?: number) => bot.handleUpdate({ update_id: ++updateId, message: {
    message_id: updateId, date: 0, chat, from: client,
    contact: { user_id: userId, first_name: 'Anna', phone_number: '+380 (67) 000-00-00' }
  } })
  const membership = (blocked: boolean) => {
    const member = { user: botUser, status: 'member' as const }
    const kicked = { user: botUser, status: 'kicked' as const, until_date: 0 }
    return bot.handleUpdate({ update_id: ++updateId, my_chat_member: {
      chat, from: client, date: 0, old_chat_member: blocked ? member : kicked, new_chat_member: blocked ? kicked : member
    } })
  }
  return { bot, data, sent, command, contact, membership }
}

it.each(['uk', 'en'])('routes every command and localizes it in %s', async language => {
  const { bot, command, data, sent } = fixture(language, { NODE_ENV: 'development', ALLOW_DEV_AUTH: '1' })
  await bot.init()
  const text = botText(language)
  await command('/start src_instagram')
  expect(data.rememberSource).toHaveBeenCalledWith(42, 'src_instagram')
  expect(sent[0]).toEqual({ chat_id: 42, text: text.start,
    reply_markup: { inline_keyboard: [[{ text: text.open, web_app: { url: publicUrl } }]] } })
  await command('/my')
  expect(data.upcoming).toHaveBeenCalledWith(42)
  expect(sent[1]!.text).toContain(text.my)
  expect(sent[1]!.text).toContain(language === 'uk' ? 'Манікюр' : 'Manicure')
  await command('/lang')
  expect(sent[2]!.text).toBe(text.lang)
  await command('/help')
  expect(sent[3]!.text).toBe(text.help)
  await command('/today')
  expect(sent[4]!.text).toContain(text.today)
  data.today.mockResolvedValueOnce(null)
  await command('/today')
  expect(sent[5]!.text).toBe(text.staffOnly)
  data.hasStaff.mockResolvedValueOnce(true)
  await command('/help')
  expect(sent[6]!.text).toContain(text.staffHelp)
  const next = language === 'uk' ? 'en' : 'uk'
  await command('/lang ' + next)
  expect(data.setLanguage).toHaveBeenCalledWith(42, next)
  expect(sent[7]!.text).toBe(botText(next).languageSaved)
  await command('/whoami')
  expect(sent[8]!.text).toBe('42')
})

it.each([{}, { NODE_ENV: 'development' }, { ALLOW_DEV_AUTH: '1' },
  { NODE_ENV: 'production', ALLOW_DEV_AUTH: '1' }])('hides /whoami with %o', async flags => {
  const { bot, command, sent } = fixture('uk', flags)
  await bot.init()
  await command('/whoami')
  expect(sent).toHaveLength(0)
})

it.each(['uk', 'en'])('handles own contact and membership in %s', async language => {
  const { bot, data, contact, membership, sent } = fixture(language)
  await bot.init()
  await contact(77)
  await contact(undefined)
  expect(data.verifyPhone).not.toHaveBeenCalled()
  expect(sent.map(message => message.text)).toEqual(Array(2).fill(botText(language).contactInvalid))
  await contact(42)
  expect(data.verifyPhone).toHaveBeenCalledWith(42, '+380670000000')
  expect(sent.at(-1)!.text).toBe(botText(language).contactSaved)
  await membership(true)
  await membership(false)
  expect(data.setBlocked.mock.calls).toEqual([[42, true], [42, false]])
})

it('rejects missing and wrong webhook secrets before using the Bot API', async () => {
  const { bot } = fixture()
  const app = Fastify()
  app.setErrorHandler((error, _, res) => {
    if (error instanceof ApiError) return res.code(error.status).send({ error: { code: error.message } })
    throw error
  })
  const secret = 'webhook-secret'
  mountTelegram(app, bot, { TELEGRAM_UPDATES_MODE: 'webhook', TELEGRAM_WEBHOOK_SECRET: secret })
  const init = vi.spyOn(bot, 'init')
  try {
    const req = { method: 'POST' as const, url: '/api/telegram/webhook', payload: { update_id: 1 } }
    for (const value of ['wrong-secret', undefined]) {
      const res = await app.inject({ ...req, headers: value ? { 'x-telegram-bot-api-secret-token': value } : undefined })
      expect(res.statusCode).toBe(401)
      expect(res.json()).toEqual({ error: { code: 'unauthorized' } })
    }
    expect(init).not.toHaveBeenCalled()
    const res = await app.inject({ ...req, headers: { 'x-telegram-bot-api-secret-token': secret } })
    expect(res.statusCode).toBe(204)
    expect(init).toHaveBeenCalledOnce()
  } finally { await app.close() }
})

it('uses the webhook secret in the application and omits the route when the token is missing', async () => {
  const env = { LOG_LEVEL: 'silent', TELEGRAM_UPDATES_MODE: 'webhook', TELEGRAM_WEBHOOK_SECRET: 'test-secret' }
  const db = {} as Database
  const enabled = createApp(db, { env: { ...env, TELEGRAM_BOT_TOKEN: token } })
  const disabled = createApp(db, { env })
  const req = { method: 'POST' as const, url: '/api/telegram/webhook', payload: { update_id: 1 } }
  try {
    const result = await enabled.inject({ ...req, headers: { 'x-telegram-bot-api-secret-token': 'wrong' } })
    expect(result.statusCode).toBe(401)
    expect(result.json()).toEqual({ error: { code: 'unauthorized' } })
    expect((await disabled.inject(req)).statusCode).toBe(404)
  } finally {
    await enabled.close()
    await disabled.close()
  }
})

it.each(['Forbidden: bot was blocked by the user', 'Bad Request: chat not found'])('marks a profile after %s', async description => {
  const { bot } = fixture()
  const requests: { chat_id: string; text: string }[] = []
  bot.api.config.use(async (_prev, method, payload) => {
    if (method !== 'sendMessage') throw new Error('Unexpected API call: ' + method)
    const message = payload as { chat_id: string; text: string }
    requests.push(message)
    if (message.chat_id === '42') return { ok: false, error_code: 403, description }
    return { ok: true, result: {} } as never
  })
  const row = { clientId: '42', clientLanguage: 'uk', clientBlocked: false, staffId: '50',
    staffLanguage: 'en', staffBlocked: false, defaultLanguage: 'uk' }
  const update = vi.fn(async () => { row.clientBlocked = true })
  const query = { innerJoin: () => query, leftJoin: () => query, select: () => query, where: () => query,
    executeTakeFirst: async () => row }
  const db = { selectFrom: () => query,
    updateTable: () => ({ set: () => ({ where: () => ({ execute: update }) }) }) } as unknown as Database
  const app = Fastify()
  const notifier = new TelegramNotifier(db, telegramDelivery(bot), app.log)
  const event = { id: 'booking-id', status: 'confirmed' as const, action: 'confirm', language: 'en' }
  notifier.changed(event)
  await notifier.flush()
  expect(update).toHaveBeenCalledOnce()
  expect(requests).toEqual([
    { chat_id: '42', text: botText('uk').notification.changed.client },
    { chat_id: '50', text: botText('en').notification.changed.staff }
  ])
  notifier.changed(event)
  await notifier.flush()
  expect(requests.filter(message => message.chat_id === '42')).toHaveLength(1)
  await app.close()
})

it('validates the four deep-link formats and the total length', () => {
  const env = { TELEGRAM_BOT_USERNAME: 'booking_bot', TELEGRAM_MINIAPP_SHORT_NAME: 'book' }
  for (const kind of ['staff', 'service', 'src', 'invite'] as const) {
    const param = kind + '_id-42'
    expect(miniAppLink(env, kind, 'id-42')).toBe('https://t.me/booking_bot/book?startapp=' + param)
    expect(parseStartParam(param)).toEqual({ kind, id: 'id-42' })
  }
  expect(parseStartParam('src_' + 'a'.repeat(60))).not.toBeNull()
  expect(parseStartParam('src_' + 'a'.repeat(61))).toBeNull()
  expect(() => miniAppLink(env, 'staff', 'a/b')).toThrow('invalid_start_param')
})

it('keeps source tags and drops other valid launch parameters from booking data', () => {
  const field = bookingSchema.shape.startParam
  expect(field.parse('src_instagram')).toBe('src_instagram')
  for (const param of ['staff_abc', 'service_abc', 'invite_secret']) expect(field.parse(param)).toBeUndefined()
  expect(field.safeParse('src_bad/tag').success).toBe(false)
})

it('answers a callback and edits the original message through the Bot API', async () => {
  const callback = vi.fn<BookingCallback>().mockResolvedValue({ answer: 'Confirmed', remove: 'all', append: 'Confirmed' })
  const { bot } = fixture('en', {}, callback)
  const calls: [string, unknown][] = []
  bot.api.config.use(async (prev, method, payload, signal) => {
    if (method === 'getMe') return prev(method, payload, signal)
    calls.push([method, payload])
    return { ok: true, result: true } as never
  })
  await bot.init()
  const from = { id: 42, is_bot: false, first_name: 'Demo', language_code: 'en' }
  const data = 'approve:af94f36e-4095-4c79-91cf-ce0eeb86f87a'
  await bot.handleUpdate({ update_id: 1, callback_query: {
    id: 'click', data, from, chat_instance: 'demo', message: {
      message_id: 1, date: 1, from: botUser, chat: { id: 42, type: 'private', first_name: 'Demo' }, text: 'Booking'
    }
  } })
  expect(callback).toHaveBeenCalledWith(expect.objectContaining({ id: 42 }), data)
  expect(calls).toEqual([
    ['answerCallbackQuery', { callback_query_id: 'click', text: 'Confirmed' }],
    ['editMessageText', { chat_id: 42, message_id: 1, text: 'Booking\n\nConfirmed', reply_markup: { inline_keyboard: [] } }]
  ])
})
