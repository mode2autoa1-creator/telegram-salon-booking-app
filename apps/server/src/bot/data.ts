import { DateTime } from 'luxon'
import { resolveRole } from '../access'
import { mergeVerifiedPhone } from '../clients'
import type { Database } from '../db'
import { mine, schedule } from '../views'
import type { BotData } from './commands'
import { setBotBlocked, upsertTelegramProfile } from './profile'

export function botData(db: Database, clock: () => Date, ownerIds?: string): BotData {
  return {
    profile: user => upsertTelegramProfile(db, user),
    async rememberSource(id, source) {
      await db.updateTable('client').set({ pending_start_param: source }).where('telegram_id', '=', String(id)).execute()
    },
    async setLanguage(id, language) {
      await db.updateTable('client').set({ language, language_selected: true }).where('telegram_id', '=', String(id)).execute()
    },
    upcoming: async id => mine(db, await resolveRole(db, id, ownerIds), 'upcoming', clock()),
    hasStaff: async id => (await resolveRole(db, id, ownerIds)).staffId !== null,
    async today(id) {
      const user = await resolveRole(db, id, ownerIds)
      if (!user.staffId) return null
      const staff = await db.selectFrom('staff').select('timezone').where('id', '=', user.staffId).executeTakeFirst()
      if (!staff) return null
      const day = DateTime.fromJSDate(clock(), { zone: staff.timezone }).toISODate()!
      return schedule(db, user, { from: day, to: day, staffId: user.staffId }, staff.timezone)
    },
    verifyPhone: (id, phone) => mergeVerifiedPhone(db, id, phone),
    setBlocked: (id, blocked) => setBotBlocked(db, id, blocked)
  }
}
