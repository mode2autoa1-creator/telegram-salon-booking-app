import { sql, type Transaction } from 'kysely'
import type { DB, JsonObject } from './database'
import type { Principal } from './access'

export async function reminders(tx: Transaction<DB>, id: string, start: Date, offsets: number[], now: Date) {
  await tx.deleteFrom('reminder').where('appointment_id', '=', id).where('kind', '=', 'appointment').where('status', '=', 'pending').execute()
  await tx.updateTable('reminder').set({ status: 'superseded' }).where('appointment_id', '=', id)
    .where('kind', '=', 'appointment').where('status', 'in', ['dispatching', 'sent']).execute()
  const rows = [...new Set(offsets)].map(minutes => ({ appointment_id: id, send_at: new Date(+start - minutes * 60000) }))
    .filter(r => +r.send_at > +now)
  if (rows.length) await tx.insertInto('reminder').values(rows).onConflict(c => c.doNothing()).execute()
}
export async function recordEvent(tx: Transaction<DB>, id: string, action: string, user: Principal | null,
  details: JsonObject, now: Date) {
  await tx.insertInto('audit_log').values({ entity_id: id, action: 'appointment.' + action, created_at: now,
    actor_telegram_id: user?.telegramId, details: sql`${JSON.stringify(details)}::jsonb` }).execute()
  await tx.insertInto('sync_outbox').values({ entity: 'appointment', entity_id: id, op: action }).execute()
}

export type StaffEvent = 'created' | 'manual' | 'rescheduled' | 'rescheduled_by_staff' | 'cancelled' | 'payment_claimed' | 'payment_reminder'

export async function queueStaffEvent(tx: Transaction<DB>, id: string, kind: StaffEvent, now: Date) {
  const visit = await tx.selectFrom('appointment').select(['start_at', 'status', 'status_changed_at'])
    .where('id', '=', id).executeTakeFirstOrThrow()
  await tx.insertInto('staff_notification').values({
    appointment_id: id, kind, visit_at: visit.start_at, visit_status: visit.status,
    visit_status_changed_at: visit.status_changed_at, send_at: now
  }).execute()
}
