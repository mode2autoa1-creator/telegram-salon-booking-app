import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { createInstance } from 'i18next'
import { I18nextProvider } from 'react-i18next'
import { afterAll, expect, it, vi } from 'vitest'
import type { Slot } from '@app/shared'
import uk from '../src/locales/uk.json'
import en from '../src/locales/en.json'
vi.stubGlobal('window', {})
const { Summary } = await import('../src/Summary')
afterAll(() => vi.unstubAllGlobals())

it('provides matching Ukrainian and English UI keys', () => {
  expect(Object.keys(uk).sort()).toEqual(Object.keys(en).sort())
})
it.each(['uk', 'en'])('renders ordered service segments and one final buffer in %s', async lang => {
  const i18n = createInstance()
  await i18n.init({ lng: lang, resources: { uk: { translation: uk }, en: { translation: en } } })
  const segments = [
    { serviceId: 'a', name: { uk: 'Манікюр', en: 'Manicure' }, durationMin: 45, price: 65000 },
    { serviceId: 'b', name: { uk: 'Покриття', en: 'Polish' }, durationMin: 30, price: 40000 }
  ]
  const slot: Slot = {
    segments, staff: { id: 'm', name: { uk: 'Міра', en: 'Mira' }, priority: 1, timezone: 'Europe/Kyiv' },
    startAt: '2026-11-30T08:00:00Z', endAt: '2026-11-30T09:15:00Z', occupiedEnd: '2026-11-30T09:30:00Z',
    bufferMin: 15, priceTotal: 105000, depositRequired: 0, currency: 'UAH'
  }
  const html = renderToStaticMarkup(createElement(I18nextProvider, { i18n }, createElement(Summary, { slot, label: n => n[lang]! })))
  expect(html).toContain(segments[0]!.name[lang as 'uk' | 'en'])
  expect(html).toContain(segments[1]!.name[lang as 'uk' | 'en'])
  expect(html.match(/<li[ >]/g)).toHaveLength(3)
  expect(html).toContain(i18n.t('buffer'))
  for (const n of [45, 30, 15]) expect(html).toContain(i18n.t('duration', { n }))
  expect(html).toContain('Europe/Kyiv')
})
