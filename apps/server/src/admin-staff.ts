import { z } from 'zod'
import { ApiError, checkStaff, lockStaff, requireTeam, type Principal } from './access'
import { auditAdmin } from './admin-audit'
import { bookingSchema } from '@app/shared'
import { civilDate, localDayBoundary } from './core-contracts'
import type { Selectable } from 'kysely'
import type { Staff } from './database'
import type { Database } from './db'

const localized = (value: z.ZodString) => z.record(z.string().min(2).max(16), value)
export const staffPatch = z.strictObject({
  name: localized(z.string().trim().min(1).max(150)).refine(v => Object.keys(v).length > 0).optional(),
  bio: localized(z.string().trim().max(2000)).optional(),
  timezone: bookingSchema.shape.timezone.optional(),
  priority: z.int().min(-2147483648).max(2147483647).optional(),
  is_active: z.boolean().optional()
}).refine(v => Object.keys(v).length > 0)

const time = z.string().regex(/^(?:(?:[01]\d|2[0-3]):[0-5]\d|24:00)(?::00)?$/).transform(v => v.slice(0, 5))
const workingHour = z.strictObject({ weekday: z.int().min(1).max(7), start: time, end: time })
export const workingHoursInput = z.array(workingHour).max(1440 * 7).transform(sortHours).refine(rows => rows.every((row, i) =>
  row.start < row.end && (i === 0 || rows[i - 1]!.weekday !== row.weekday || rows[i - 1]!.end <= row.start)))
const instant = bookingSchema.shape.startAt.refine(s => !s.startsWith('0000-'))
export const timeOffQuery = z.union([
  z.object({ from: civilDate, to: civilDate, staffId: z.uuid() }).refine(v => v.from <= v.to),
  z.object({ from: instant, to: instant, staffId: z.uuid() }).refine(v => Date.parse(v.from) < Date.parse(v.to))
])

function sortHours<T extends { weekday: number; start: string }>(rows: T[]) {
  return rows.sort((a, b) => a.weekday - b.weekday || a.start.localeCompare(b.start))
}

function staffView(row: Selectable<Staff>, now: Date) {
  return {
    id: row.id, name: row.name, bio: row.bio, photo: row.photo, timezone: row.timezone, priority: row.priority,
    is_active: row.is_active, telegramLinked: row.telegram_id !== null,
    inviteActive: row.telegram_id === null && Boolean(row.invite_token && row.expires_at && row.expires_at > now)
  }
}
export async function listStaff(db: Database, user: Principal, now: Date) {
  requireTeam(user)
  let query = db.selectFrom('staff').selectAll().orderBy('priority').orderBy('id')
  if (user.role === 'staff') query = query.where('id', '=', user.staffId!)
  return { staff: (await query.execute()).map(row => staffView(row, now)) }
}

export async function updateStaff(db: Database, user: Principal, id: string, input: z.infer<typeof staffPatch>, now: Date) {
  checkStaff(user, id)
  if (user.role !== 'owner' && (input.priority !== undefined || input.is_active !== undefined))
    throw new ApiError(403, 'forbidden')
  return db.transaction().execute(async tx => {
    const row = await tx.updateTable('staff').set(input).where('id', '=', id).returningAll().executeTakeFirst()
    if (!row) throw new ApiError(404, 'not_found')
    await auditAdmin(tx, user, id, 'staff.updated', now, Object.keys(input))
    return { staff: staffView(row, now) }
  })
}

async function getStaffTimezone(db: Database, id: string) {
  const row = await db.selectFrom('staff').select('timezone').where('id', '=', id).executeTakeFirst()
  if (!row) throw new ApiError(404, 'not_found')
  return row.timezone
}
export async function getWorkingHours(db: Database, user: Principal, id: string) {
  checkStaff(user, id)
  await getStaffTimezone(db, id)
  const rows = await db.selectFrom('working_hours').selectAll().where('staff_id', '=', id)
    .orderBy('weekday').orderBy('start_time').execute()
  return { workingHours: rows.map(row => ({
    weekday: row.weekday, start: row.start_time.slice(0, 5), end: row.end_time.slice(0, 5)
  })) }
}

export async function replaceWorkingHours(db: Database, user: Principal, id: string, input: z.infer<typeof workingHoursInput>, now: Date) {
  checkStaff(user, id)
  return db.transaction().execute(async tx => {
    await lockStaff(tx, id)
    await tx.deleteFrom('working_hours').where('staff_id', '=', id).execute()
    if (input.length) await tx.insertInto('working_hours').values(input.map(row => ({
      staff_id: id, weekday: row.weekday, start_time: row.start, end_time: row.end
    }))).execute()
    await auditAdmin(tx, user, id, 'staff.working_hours_replaced', now, ['working_hours'])
    return { workingHours: input }
  })
}

export async function listTimeOff(db: Database, user: Principal, input: z.infer<typeof timeOffQuery>) {
  checkStaff(user, input.staffId)
  const zone = await getStaffTimezone(db, input.staffId)
  const bound = (value: string, last: boolean) => {
    if (value.length !== 10) return new Date(value)
    return localDayBoundary(value, zone, last).toJSDate()
  }
  const from = bound(input.from, false), until = bound(input.to, true)
  if (+until <= +from) return { timeOff: [] }
  const rows = await db.selectFrom('time_off').selectAll().where('staff_id', '=', input.staffId)
    .where('start_at', '<', until).where('end_at', '>', from).orderBy('start_at').orderBy('id').execute()
  return { timeOff: rows.map(row => ({
    id: row.id, staffId: row.staff_id, startAt: row.start_at, endAt: row.end_at, reason: row.reason
  })) }
}
