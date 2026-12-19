import type { Database } from './db'

export class ApiError extends Error {
  constructor(readonly status: number, code: string, readonly details: Record<string, unknown> = {}) { super(code) }
}
export interface Principal { role: 'client' | 'staff' | 'owner'; telegramId: number; staffId: string | null }
export async function resolveRole(db: Database, telegramId: number, ownerIds = ''): Promise<Principal> {
  const staff = await db.selectFrom('staff').select('id').where('telegram_id', '=', String(telegramId)).executeTakeFirst()
  const owner = ownerIds.split(',').some(id => id.trim() === String(telegramId))
  return { telegramId, staffId: staff?.id ?? null, role: owner ? 'owner' : staff ? 'staff' : 'client' }
}
export function requireTeam(user: Principal) {
  if (user.role === 'client') throw new ApiError(403, 'forbidden')
}
export function checkStaff(user: Principal, staffId: string) {
  requireTeam(user)
  if (user.role === 'staff' && staffId.toLowerCase() !== user.staffId) throw new ApiError(404, 'not_found')
}
export async function lockStaff(db: Database, staffId: string) {
  const staff = await db.selectFrom('staff').selectAll().where('id', '=', staffId).forNoKeyUpdate().executeTakeFirst()
  if (!staff) throw new ApiError(404, 'not_found')
  return staff
}

export function requireOwner(user: Principal) {
  if (user.role !== 'owner') throw new ApiError(403, 'forbidden')
}
