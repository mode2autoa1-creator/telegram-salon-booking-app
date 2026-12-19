import { createRoot } from 'react-dom/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import '@fontsource-variable/inter'
import './i18n'
import './style.css'
import { App } from './App'
import { nativeButtons, realTelegram, telegram } from './platform'

const root = document.documentElement
root.dataset.theme = telegram?.colorScheme ?? (window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light')
// Inside real Telegram the page colours follow the user's Telegram theme; the brand accent stays ours.
if (realTelegram) {
  const p = telegram?.themeParams
  if (p?.bg_color) root.style.setProperty('--bg', p.bg_color)
  if (p?.text_color) root.style.setProperty('--ink', p.text_color)
  if (p?.hint_color) root.style.setProperty('--muted', p.hint_color)
  root.style.setProperty('--surface', 'color-mix(in srgb, var(--bg) 94%, var(--ink))')
  root.style.setProperty('--surface-2', 'color-mix(in srgb, var(--bg) 88%, var(--ink))')
  root.style.setProperty('--bg-glow', 'color-mix(in srgb, var(--bg) 90%, var(--accent))')
}
if (nativeButtons) root.dataset.native = '1'
telegram?.ready?.()
telegram?.expand?.()
createRoot(document.getElementById('root')!).render(<QueryClientProvider client={new QueryClient({
  defaultOptions: { queries: { retry: 1, refetchOnWindowFocus: false }, mutations: { retry: false } }
})}><App /></QueryClientProvider>)
