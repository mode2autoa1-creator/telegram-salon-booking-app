import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import { bookingSchema } from '@app/shared'
import { ApiError, requireOwner, type Principal } from './access'
import { auditAdmin } from './admin-audit'
import { configuration } from './availability'
import type { Database } from './db'
import { botLanguages } from './bot/i18n'

const language = z.string().refine(code => botLanguages.some(([available]) => available === code))
const link = z.url({ protocol: /^https?$/i, hostname: /.+/ }).max(2048).nullable()
const text = (max: number) => z.string().trim().max(max)
const integer = (min: number, max: number) => z.int().min(min).max(max)
const unique = (values: readonly unknown[]) => new Set(values).size === values.length
const validCurrencies = new Set(Intl.supportedValuesOf('currency'))
const digestTime = z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d(?::00)?$/).transform(s => s.slice(0, 5)).nullable()
const profileInput = z.strictObject({
  name: text(150).min(1), description: text(4000), address: text(500).nullable(), map_url: link,
  contacts: text(1000).nullable(), timezone: bookingSchema.shape.timezone,
  currency: z.string().refine(code => validCurrencies.has(code)),
  default_language: language, enabled_languages: z.array(language).min(1).refine(unique), policy_url: link
}).partial()
const rulesInput = z.strictObject({
  slot_step_min: integer(1, 1440), min_notice_hours: integer(0, 8784), max_advance_days: integer(0, 366),
  cancel_window_hours: integer(0, 8784), auto_confirm: z.boolean(), hold_minutes: integer(1, 1440),
  reminder_offsets_min: z.array(integer(0, 527040)).max(20).refine(unique),
  pending_timeout_hours: integer(1, 8784).nullable(), status_correction_hours: integer(0, 8784),
  deposit_requisites: text(4000).nullable(), deposit_link: link, digest_time: digestTime
}).partial()
export const settingsPatch = z.strictObject({
  business: profileInput.optional(), settings: rulesInput.optional()
}).refine(({ business, settings }) => Object.keys(business ?? {}).length + Object.keys(settings ?? {}).length > 0)
  .refine(({ business }) => !business?.default_language || !business.enabled_languages ||
    business.enabled_languages.includes(business.default_language))

function settingsView({ business, settings }: Awaited<ReturnType<typeof configuration>>) {
  return { business, settings: { ...settings, digest_time: settings.digest_time?.slice(0, 5) ?? null } }
}

export async function getSettings(db: Database, user: Principal) {
  requireOwner(user)
  return db.transaction().setIsolationLevel('repeatable read').execute(async tx => settingsView(await configuration(tx)))
}

export async function updateSettings(db: Database, user: Principal, input: z.infer<typeof settingsPatch>, now: Date) {
  requireOwner(user)
  return db.transaction().execute(async tx => {
    const business = await tx.selectFrom('business').selectAll().where('id', '=', 1).forUpdate().executeTakeFirstOrThrow()
    const settings = await tx.selectFrom('settings').selectAll().where('business_id', '=', 1).forUpdate().executeTakeFirstOrThrow()
    const previous = settingsView({ business, settings })
    const profile = { ...business, ...input.business }
    if (!profile.enabled_languages.includes(profile.default_language)) throw new ApiError(400, 'invalid_request')
    const businessFields = Object.entries(input.business ?? {}).filter(([key, value]) =>
      !isDeepStrictEqual(business[key as keyof typeof business], value)).map(([key]) => 'business.' + key)
    const settingsFields = Object.entries(input.settings ?? {}).filter(([key, value]) =>
      !isDeepStrictEqual(previous.settings[key as keyof typeof settings], value)).map(([key]) => 'settings.' + key)
    const updatedBusiness = businessFields.length && input.business
      ? await tx.updateTable('business').set(input.business).where('id', '=', 1).returningAll().executeTakeFirstOrThrow()
      : business
    const updatedSettings = settingsFields.length && input.settings
      ? await tx.updateTable('settings').set(input.settings).where('business_id', '=', 1).returningAll().executeTakeFirstOrThrow()
      : settings
    const fields = [...businessFields, ...settingsFields].sort()
    if (fields.length) await auditAdmin(tx, user, '00000000-0000-0000-0000-000000000000', 'business.settings_updated', now, fields)
    return settingsView({ business: updatedBusiness, settings: updatedSettings })
  })
}
