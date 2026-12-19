import { createHash, timingSafeEqual } from 'node:crypto'
import { Bot, GrammyError, type Context } from 'grammy'
import type { FastifyInstance } from 'fastify'
import { ApiError } from '../access'
import type { DeliverMessage } from '../notifier'
import type { BookingCallback } from './callbacks'
import { botHandlers, type BotCommand, type BotData } from './commands'
import { botLanguages, botText } from './i18n'
import type { TelegramIdentity } from './profile'

const webhookPath = '/api/telegram/webhook'
const allowedUpdates = ['message', 'my_chat_member', 'callback_query'] as const
type CommandLanguage = NonNullable<Parameters<Bot['api']['setMyCommands']>[1]>['language_code']
const updates = () => [...allowedUpdates]

function identity(from: NonNullable<Context['from']>): TelegramIdentity {
  return { id: from.id, firstName: from.first_name, lastName: from.last_name,
    username: from.username, languageCode: from.language_code }
}

export function telegramBot(data: BotData, token: string, env: NodeJS.ProcessEnv, callback?: BookingCallback) {
  const bot = new Bot(token, { client: { timeoutSeconds: 45, sensitiveLogs: false } })
  const publicUrl = env.PUBLIC_BASE_URL || undefined
  const dev = env.NODE_ENV === 'development' && env.ALLOW_DEV_AUTH === '1'
  const handlers = botHandlers(data, {
    async send(chatId, text, webApp) {
      await bot.api.sendMessage(chatId, text, webApp ? {
        reply_markup: { inline_keyboard: [[{ text: webApp.text, web_app: { url: webApp.url } }]] }
      } : undefined)
    }
  }, { publicUrl, dev })
  const commands: BotCommand[] = ['start', 'my', 'lang', 'help', 'today']
  if (dev) commands.push('whoami')
  const privateChat = bot.chatType('private')
  for (const command of commands) privateChat.command(command, async ctx => {
    if (ctx.from) await handlers.command(identity(ctx.from), command, ctx.match.trim())
  })
  privateChat.on('message:contact', async ctx => {
    if (ctx.from) await handlers.contact(identity(ctx.from), {
      userId: ctx.message.contact.user_id, phone: ctx.message.contact.phone_number
    })
  })
  privateChat.on('my_chat_member', async ctx => {
    const status = ctx.myChatMember.new_chat_member.status
    // In a private chat this update reports whether the user blocked or unblocked the bot.
    if (ctx.from.id === ctx.chat.id && (status === 'kicked' || status === 'member')) {
      await handlers.membership(identity(ctx.from), status === 'kicked')
    }
  })
  if (callback) privateChat.on('callback_query:data', async ctx => {
    const data = ctx.callbackQuery.data
    const result = await callback(identity(ctx.from), data).catch(() => ({
      answer: botText(ctx.from.language_code ?? '').callback.unavailable
    }) as Awaited<ReturnType<BookingCallback>>)
    await ctx.answerCallbackQuery({ text: result.answer })
    const message = ctx.callbackQuery.message
    if (!result.remove || !message || !('text' in message)) return
    const inline_keyboard = result.remove === 'all' ? [] : (message.reply_markup?.inline_keyboard ?? [])
      .map(row => row.filter(button => !('callback_data' in button) || button.callback_data !== data))
      .filter(row => row.length)
    try {
      if (result.append && message.text) {
        await ctx.editMessageText(message.text + '\n\n' + result.append, { reply_markup: { inline_keyboard } })
      } else {
        await ctx.editMessageReplyMarkup({ reply_markup: { inline_keyboard } })
      }
    } catch (error) {
      if (!(error instanceof GrammyError) || !/message is not modified/i.test(error.description)) throw error
    }
  })
  return bot
}

export function mountTelegram(app: FastifyInstance, bot: Bot, env: NodeJS.ProcessEnv) {
  const mode = env.TELEGRAM_UPDATES_MODE ?? 'polling'
  if (mode !== 'polling' && mode !== 'webhook') throw new Error('Invalid TELEGRAM_UPDATES_MODE')
  const publicUrl = env.PUBLIC_BASE_URL || undefined
  let running: Promise<void> | undefined

  if (mode === 'webhook') {
    const secret = env.TELEGRAM_WEBHOOK_SECRET
    if (!secret || !/^[A-Za-z0-9_-]{1,256}$/.test(secret)) throw new Error('Invalid TELEGRAM_WEBHOOK_SECRET')
    const digest = (value: string) => createHash('sha256').update(value).digest()
    const expected = digest(secret)
    app.post<{ Body: Parameters<Bot['handleUpdate']>[0] }>(webhookPath, {
      config: { rateLimit: false },
      async onRequest(req) {
        const provided = req.headers['x-telegram-bot-api-secret-token']
        if (typeof provided !== 'string' || !timingSafeEqual(digest(provided), expected))
          throw new ApiError(401, 'unauthorized')
      }
    }, async (req, res) => {
      if (!Number.isInteger(req.body?.update_id)) throw new ApiError(400, 'invalid_request')
      await bot.init()
      await bot.handleUpdate(req.body)
      return res.code(204).send()
    })
    if (publicUrl) app.addHook('onListen', async () => {
      running = bot.api.setWebhook(new URL(webhookPath, publicUrl).href, { secret_token: secret, allowed_updates: updates() })
        .then(() => undefined).catch(() => { app.log.error('Telegram webhook setup failed') })
    })
  } else {
    bot.catch(() => { app.log.error('Telegram update failed') })
    app.addHook('onListen', async () => {
      running = bot.start({ allowed_updates: updates(), async onStart() {
        try {
          for (const [language_code, text] of botLanguages) {
            await bot.api.setMyCommands(Object.entries(text.commands).map(([command, description]) => ({ command, description })),
              { language_code: language_code as CommandLanguage })
          }
        } catch {
          app.log.error('Telegram command setup failed')
        }
        if (publicUrl) {
          try {
            await bot.api.setChatMenuButton({ menu_button: { type: 'web_app', text: botText('uk').open, web_app: { url: publicUrl } } })
          } catch {
            app.log.error('Telegram menu setup failed')
          }
        }
      } }).catch(() => { app.log.error('Telegram polling failed') })
    })
  }
  app.addHook('preClose', async () => {
    if (bot.isRunning()) {
      try { await bot.stop() } catch { app.log.error('Telegram polling shutdown failed') }
    }
    await running
  })
}

export function telegramDelivery(bot: Bot): DeliverMessage {
  return async (id, text, keyboard) => {
    try {
      await bot.api.sendMessage(id, text, keyboard ? { reply_markup: keyboard } : undefined)
      return 'sent'
    } catch (err) {
      if (err instanceof GrammyError) {
        if (/bot was blocked|chat not found/i.test(err.description)) return 'blocked'
        if (err.error_code === 429 || err.error_code >= 500) return 'retry'
      }
      return 'failed'
    }
  }
}
