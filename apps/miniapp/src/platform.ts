type Haptic = { impactOccurred?: (style: 'light' | 'medium' | 'heavy') => void; notificationOccurred?: (type: 'error' | 'success' | 'warning') => void; selectionChanged?: () => void }
export type NativeButton = {
  show: () => void; hide: () => void; onClick: (cb: () => void) => void; offClick: (cb: () => void) => void
  setParams?: (p: { text?: string; is_active?: boolean; is_visible?: boolean }) => void
  showProgress?: (leaveActive?: boolean) => void; hideProgress?: () => void
}
type WebApp = {
  initData?: string
  initDataUnsafe: { user?: { id: number; first_name: string; language_code?: string }; start_param?: string }
  colorScheme?: 'light' | 'dark'
  themeParams?: { bg_color?: string; text_color?: string; hint_color?: string }
  HapticFeedback?: Haptic
  MainButton?: NativeButton
  BackButton?: NativeButton
  isVersionAtLeast?: (version: string) => boolean
  ready?: () => void
  expand?: () => void
}
declare global { interface Window { Telegram?: { WebApp: WebApp } } }

/** Inside real Telegram (non-empty initData) the mock is never installed, whatever the env flag says. */
const insideTelegram = !!window.Telegram?.WebApp?.initData
export const mock = import.meta.env.VITE_MOCK_TELEGRAM === '1' && !insideTelegram
if (mock) {
  const dark = window.matchMedia('(prefers-color-scheme: dark)').matches
  window.Telegram = {
    WebApp: {
      // ?as=staff|owner switches the demo identity (dev IDs sit outside the real Telegram ID range).
      initDataUnsafe: { user: { id: { staff: 90000000002, owner: 90000000003 }[new URLSearchParams(location.search).get('as') ?? ''] ?? 700000001, first_name: 'Demo', language_code: 'uk' } },
      colorScheme: dark ? 'dark' : 'light'
    }
  }
}
export const telegram = window.Telegram?.WebApp
/** True only inside real Telegram: page colours then follow the Telegram theme. */
export const realTelegram = insideTelegram
/** The app can talk to the API: either the dev mock or a real Telegram session with initData. */
export const canUse = mock || insideTelegram
/** Native MainButton / BackButton exist only on real Telegram clients (Bot API 6.0+). */
export const nativeButtons = insideTelegram && !!telegram?.MainButton && !!telegram?.BackButton && (telegram.isVersionAtLeast?.('6.1') ?? true)
export const localZone = Intl.DateTimeFormat().resolvedOptions().timeZone
/** Safe haptics: no-op outside Telegram or on old clients. */
export const haptic = {
  tap: () => telegram?.HapticFeedback?.impactOccurred?.('light'),
  select: () => telegram?.HapticFeedback?.selectionChanged?.(),
  ok: () => telegram?.HapticFeedback?.notificationOccurred?.('success'),
  warn: () => telegram?.HapticFeedback?.notificationOccurred?.('warning')
}
