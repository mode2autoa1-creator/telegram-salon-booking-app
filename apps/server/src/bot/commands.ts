import { parseStartParam } from '@app/shared'
import { ApiError } from '../access'
import { botLanguage, botLanguages, botText } from './i18n'
import type { TelegramIdentity } from './profile'

export type BotCommand = keyof ReturnType<typeof botText>['commands'] | 'whoami'
export interface BotSender {
  send(chatId: number, text: string, webApp?: { text: string; url: string }): Promise<void>
}
interface Visit {
  startAt: string
  staff: { timezone: string }
  segments: { name: Record<string, string> }[]
}
export interface BotData {
  profile(user: TelegramIdentity): Promise<{ language: string }>
  rememberSource(id: number, source: string): Promise<void>
  setLanguage(id: number, language: string): Promise<void>
  upcoming(id: number): Promise<Visit[]>
  hasStaff(id: number): Promise<boolean>
  today(id: number): Promise<Visit[] | null>
  verifyPhone(id: number, phone: string): Promise<unknown>
  setBlocked(id: number, blocked: boolean): Promise<void>
}

function formatVisits(title: string, visits: Visit[], language: string) {
  if (!visits.length) return botText(language).empty
  const lines = visits.slice(0, 10).map(visit => {
    const when = new Intl.DateTimeFormat(botLanguage(language), {
      timeZone: visit.staff.timezone, dateStyle: 'short', timeStyle: 'short'
    }).format(new Date(visit.startAt))
    const services = visit.segments.map(({ name }) => name[language] ?? name.uk ?? name.en ?? '').filter(Boolean)
    return [when, ...services].join(' · ').slice(0, 350)
  })
  return [title, ...lines].join('\n')
}

export function botHandlers(data: BotData, sender: BotSender, options: { publicUrl?: string; dev: boolean }) {
  return {
    async command(user: TelegramIdentity, command: BotCommand, args: string) {
      if (command === 'whoami') {
        if (options.dev) await sender.send(user.id, String(user.id))
        return
      }
      const { language } = await data.profile(user)
      const text = botText(language)
      switch (command) {
        case 'start':
          if (parseStartParam(args)?.kind === 'src') await data.rememberSource(user.id, args)
          await sender.send(user.id, text.start, options.publicUrl ? { text: text.open, url: options.publicUrl } : undefined)
          break
        case 'my':
          await sender.send(user.id, formatVisits(text.my, await data.upcoming(user.id), language))
          break
        case 'lang':
          if (!botLanguages.some(([code]) => code === args)) {
            await sender.send(user.id, text.lang)
            break
          }
          await data.setLanguage(user.id, args)
          await sender.send(user.id, botText(args).languageSaved)
          break
        case 'help':
          await sender.send(user.id, await data.hasStaff(user.id) ? [text.help, text.staffHelp].join('\n') : text.help)
          break
        case 'today': {
          const visits = await data.today(user.id)
          await sender.send(user.id, visits === null ? text.staffOnly : formatVisits(text.today, visits, language))
          break
        }
      }
    },
    async contact(user: TelegramIdentity, contact: { userId?: number; phone: string }) {
      const { language } = await data.profile(user)
      const text = botText(language)
      const phone = '+' + contact.phone.trim().replace(/^\+/, '').replace(/[\s().-]/g, '')
      if (contact.userId !== user.id || !/^\+[1-9]\d{7,14}$/.test(phone)) {
        await sender.send(user.id, text.contactInvalid)
        return
      }
      try {
        await data.verifyPhone(user.id, phone)
      } catch (err) {
        if (!(err instanceof ApiError) || err.message !== 'phone_already_linked') throw err
        await sender.send(user.id, text.contactConflict)
        return
      }
      await sender.send(user.id, text.contactSaved)
    },
    async membership(user: TelegramIdentity, blocked: boolean) {
      await data.profile(user)
      await data.setBlocked(user.id, blocked)
    }
  }
}
