import { sql } from 'kysely'
import type { z } from 'zod'
import { ApiError, checkStaff, lockStaff, type Principal } from './access'
import type { blockInput } from './core-contracts'
import type { Database } from './db'
import { active } from './lifecycle'

/** Quick time block for a master. Refuses to overlap an active appointment, because it would hide a real visit. */
export async function addTimeOff(db: Database, user: Principal, input: z.infer<typeof blockInput>, now: Date) {
  checkStaff(user, input.staffId)
  const start = new Date(input.startAt), end = new Date(input.endAt)
  return db.transaction().execute(async tx => {
    await lockStaff(tx, input.staffId) // same row lock as bookings: no booking slips in between
    const clash = await tx.selectFrom('appointment').select('id').where('staff_id', '=', input.staffId).where('status', 'in', active)
      .where('start_at', '<', end).where('occupied_end', '>', start).executeTakeFirst()
    if (clash) throw new ApiError(409, 'conflicts_with_appointment')
    const row = await tx.insertInto('time_off').values({ staff_id: input.staffId, start_at: start, end_at: end, reason: input.reason ?? null })
      .returning('id').executeTakeFirstOrThrow()
    await tx.insertInto('audit_log').values({ entity_id: row.id, action: 'time_off.created', created_at: now,
      actor_telegram_id: user.telegramId, details: sql`${JSON.stringify({ staffId: input.staffId, start: input.startAt, end: input.endAt })}::jsonb` }).execute()
    return { id: row.id }
  })
}
export async function removeTimeOff(db: Database, user: Principal, id: string, now: Date) {
  return db.transaction().execute(async tx => {
    const block = await tx.selectFrom('time_off').selectAll().where('id', '=', id).forUpdate().executeTakeFirst()
    if (!block) throw new ApiError(404, 'not_found')
    checkStaff(user, block.staff_id)
    await tx.deleteFrom('time_off').where('id', '=', id).execute()
    await tx.insertInto('audit_log').values({ entity_id: id, action: 'time_off.removed', created_at: now,
      actor_telegram_id: user.telegramId, details: sql`${JSON.stringify({ staffId: block.staff_id })}::jsonb` }).execute()
  })
}
