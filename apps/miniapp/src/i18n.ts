import i18n from 'i18next'
import { initReactI18next } from 'react-i18next'
import { telegram } from './platform'
const files = import.meta.glob<Record<string, string>>('./locales/*.json', { eager: true, import: 'default' })
const resources = Object.fromEntries(Object.entries(files).map(([path, translation]) => [path.split('/').at(-1)!.split('.')[0], { translation }]))
void i18n.use(initReactI18next).init({
  resources, fallbackLng: 'uk', supportedLngs: Object.keys(resources),
  lng: localStorage.getItem('language') ?? telegram?.initDataUnsafe.user?.language_code ?? 'uk', interpolation: { escapeValue: false }
})
document.documentElement.lang = i18n.resolvedLanguage ?? 'uk'
i18n.on('languageChanged', lang => { document.documentElement.lang = lang; localStorage.setItem('language', lang) })
export default i18n
