import { useEffect } from 'react'
import { nativeButtons, telegram } from './platform'

/** Drives Telegram's native MainButton. No-op outside real Telegram (a web bar is rendered instead). */
export function useMainButton(o: { visible: boolean; text: string; disabled: boolean; loading: boolean; onClick: () => void }) {
  useEffect(() => {
    const b = telegram?.MainButton
    if (!nativeButtons || !b) return
    b.setParams?.({ text: o.text, is_active: !o.disabled, is_visible: o.visible })
    if (!o.visible) { b.hide(); return }
    b.show()
    if (o.loading) b.showProgress?.(false); else b.hideProgress?.()
    b.onClick(o.onClick)
    return () => b.offClick(o.onClick)
  })
  useEffect(() => () => { if (nativeButtons) telegram?.MainButton?.hide() }, [])
}

/** Drives Telegram's native BackButton. */
export function useBackButton(visible: boolean, onClick: () => void) {
  useEffect(() => {
    const b = telegram?.BackButton
    if (!nativeButtons || !b) return
    if (!visible) { b.hide(); return }
    b.show(); b.onClick(onClick)
    return () => b.offClick(onClick)
  })
}
