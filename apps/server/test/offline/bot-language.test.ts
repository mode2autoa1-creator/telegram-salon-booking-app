import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import Fastify from 'fastify'
import { expect, it, vi } from 'vitest'
import en from '../../src/bot/i18n/en'
import type { Database } from '../../src/db'

it('enables a file-based language and uses it for client and staff notifications', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'booking-locales-'))
  const app = Fastify()
  const translation = {
    ...en,
    notification: {
      ...en.notification,
      changed: { client: 'Twoja wizyta została zmieniona.', staff: 'Wizyta klienta została zmieniona.' }
    }
  }
  try {
    vi.stubEnv('BOT_LOCALES_DIR', dir)
    await writeFile(join(dir, 'pl.mjs'), 'export default ' + JSON.stringify(translation))
    const { settingsPatch } = await import('../../src/admin-settings')
    const { TelegramNotifier } = await import('../../src/notifier')
    const settings = settingsPatch.parse({ business: { default_language: 'pl', enabled_languages: ['uk', 'en', 'pl'] } })
    const business = { enabled_languages: settings.business!.enabled_languages!, default_language: settings.business!.default_language! }
    expect(business.enabled_languages).toEqual(['uk', 'en', 'pl'])
    const row = {
      clientId: '4503599627370601', staffId: '4503599627370501', clientLanguage: business.enabled_languages.at(-1),
      staffLanguage: null, defaultLanguage: business.default_language
    }
    const query = {
      innerJoin: () => query, leftJoin: () => query, select: () => query, where: () => query,
      executeTakeFirst: async () => row
    }
    const db = { selectFrom: () => query } as unknown as Database
    const send = vi.fn(async () => 'sent' as const)
    const notifier = new TelegramNotifier(db, send, app.log)
    notifier.changed({ id: 'demo', status: 'confirmed', action: 'confirm', language: 'pl' })
    await notifier.flush()
    expect(send.mock.calls).toEqual([
      [row.clientId, translation.notification.changed.client],
      [row.staffId, translation.notification.changed.staff]
    ])
  } finally {
    vi.unstubAllEnvs()
    await app.close()
    await rm(dir, { recursive: true, force: true })
  }
})
