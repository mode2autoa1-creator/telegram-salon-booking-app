import { canUse, mock, telegram } from './platform'
import type { Slot } from '@app/shared'
const base = import.meta.env.VITE_API_BASE_URL ?? '/api'
export class ApiError extends Error {
  constructor(readonly code: string, readonly slots: Slot[] = [], readonly details: Record<string, unknown> = {}) { super(code) }
}
async function request<T>(path: string, init: RequestInit): Promise<T> {
  const res = await fetch(base + path, init)
  if (res.status === 204) return undefined as T
  const body = await res.json()
  if (!res.ok) throw new ApiError(body.error?.code ?? 'failed', body.error?.slots, body.error ?? {})
  return body
}
export interface AuthInfo { user?: { preferredLanguage?: string | null }; launch?: { kind: 'staff' | 'service'; id: string } | null }
/** Details of the last successful Telegram login (launch target, preferred language) and the last login error code. */
export let authInfo: AuthInfo | undefined
export let authError: string | undefined
let login: Promise<string> | undefined
function session() {
  if (!canUse) throw new ApiError('unavailable')
  // Real Telegram: the server verifies the raw initData string. The dev mock only exists in development.
  const [path, payload] = mock ? ['/auth/dev', { telegramId: telegram?.initDataUnsafe.user?.id }] : ['/auth/telegram', { initData: telegram?.initData }]
  return login ??= request<{ token: string } & AuthInfo>(path, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload)
  }).then(r => { authInfo = r; authError = undefined; return r.token }).catch(e => { login = undefined; authError = e instanceof ApiError ? e.code : 'failed'; throw e })
}
export async function api<T>(path: string, body?: unknown, post = !!body, method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'): Promise<T> {
  const send = async () => request<T>(path, {
    method: method ?? (post ? 'POST' : 'GET'), headers: {
      Authorization: 'Bearer ' + await session(),
      ...(body ? { 'Content-Type': 'application/json' } : {})
    }, body: body ? JSON.stringify(body) : undefined
  })
  try { return await send() } catch (e) {
    if (!(e instanceof ApiError) || e.code !== 'unauthorized') throw e
    login = undefined
    return send()
  }
}
