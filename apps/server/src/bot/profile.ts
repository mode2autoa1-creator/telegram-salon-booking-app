import { sql } from 'kysely'
import type { Database } from '../db'
import { botLanguage } from './i18n'

export interface TelegramIdentity {
  id: number
  firstName: string
  lastName?: string
  username?: string
  languageCode?: string
}

export function upsertTelegramProfile(db: Database, user: TelegramIdentity, source?: string) {
  const name = [user.firstName, user.lastName].filter(Boolean).join(' ')
  const language = botLanguage(user.languageCode)
  const username = user.username ?? null
  return db.insertInto('client').values({
    telegram_id: user.id, name, username, language, pending_start_param: source, phone: '',
    timezone: sql<string>`coalesce((select timezone from business order by id limit 1), 'UTC')`
  }).onConflict(c => c.column('telegram_id').doUpdateSet({
    name, username, pending_start_param: source,
    language: user.languageCode ? sql<string>`case when client.language_selected then client.language else excluded.language end` : undefined
  }))
    .returning(['language', 'pending_start_param']).executeTakeFirstOrThrow()
}

export async function setBotBlocked(db: Database, telegramId: number | string, blocked: boolean) {
  await db.updateTable('client').set({ bot_blocked: blocked }).where('telegram_id', '=', String(telegramId)).execute()
}
