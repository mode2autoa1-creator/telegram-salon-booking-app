import { createHash, randomBytes } from 'node:crypto'
import { sql, type Transaction } from 'kysely'
import { ApiError, type Principal } from '../access'
import type { DB } from '../database'
import type { Database } from '../db'
import { miniAppLink } from './links'

const expiresAfterMs = 24 * 60 * 60 * 1000
const unknownStaff = '00000000-0000-0000-0000-000000000000'
const digest = (token: string) => createHash('sha256').update(token).digest('hex')

function audit(db: Database, staffId: string, telegramId: number, action: string, now: Date) {
  return db.insertInto('audit_log').values({
    entity_id: staffId, actor_telegram_id: telegramId, action: 'staff.invite.' + action, created_at: now
  }).execute()
}

export async function issueStaffInvite(db: Database, user: Principal, staffId: string, env: NodeJS.ProcessEnv, now: Date) {
  if (user.role !== 'owner') throw new ApiError(403, 'forbidden')
  const token = randomBytes(32).toString('base64url')
  const url = miniAppLink(env, 'invite', token)
  const expiresAt = new Date(+now + expiresAfterMs)
  await db.transaction().execute(async tx => {
    const staff = await tx.selectFrom('staff').select('telegram_id').where('id', '=', staffId).forUpdate().executeTakeFirst()
    if (!staff) throw new ApiError(404, 'not_found')
    if (staff.telegram_id) throw new ApiError(409, 'staff_already_linked')
    await tx.updateTable('staff').set({ invite_token: digest(token), expires_at: expiresAt }).where('id', '=', staffId).execute()
    await audit(tx, staffId, user.telegramId, 'issued', now)
  })
  return { url, expiresAt: expiresAt.toISOString() }
}

// Returns business errors so the caller can commit the audit entry before replying.
export async function redeemStaffInvite(tx: Transaction<DB>, telegramId: number, token: string, now: Date) {
  await sql`select pg_advisory_xact_lock(${String(telegramId)}::bigint)`.execute(tx)
  const staff = await tx.selectFrom('staff').select(['id', 'telegram_id', 'expires_at'])
    .where('invite_token', '=', digest(token)).forUpdate().executeTakeFirst()
  const reject = async (status: number, code: string) => {
    await audit(tx, staff?.id ?? unknownStaff, telegramId, code, now)
    return new ApiError(status, code)
  }
  if (!staff) return reject(404, 'invite_not_found')
  if (staff.telegram_id) return reject(409, 'invite_used')
  if (!staff.expires_at || +staff.expires_at <= +now) return reject(410, 'invite_expired')
  const linked = await tx.selectFrom('staff').select('id').where('telegram_id', '=', String(telegramId)).executeTakeFirst()
  if (linked) return reject(409, 'telegram_already_linked')
  await tx.updateTable('staff').set({ telegram_id: telegramId }).where('id', '=', staff.id).execute()
  await audit(tx, staff.id, telegramId, 'redeemed', now)
}
