import { sql } from 'kysely'
import { jsonArrayFrom, jsonObjectFrom } from 'kysely/helpers/postgres'
import { z } from 'zod'
import { ApiError } from './access'
import { lockPhone } from './clients'
import type { Database } from './db'
import { active, appointmentQuery, applyStatus } from './lifecycle'

export const confirmDeletion = z.strictObject({ confirm: z.literal(true) })

export async function exportClient(db: Database, telegramId: number) {
  return db.transaction().setIsolationLevel('repeatable read').execute(async tx => {
    const client = await tx.selectFrom('client').selectAll().where('telegram_id', '=', String(telegramId)).executeTakeFirst()
    if (!client) throw new ApiError(404, 'not_found')

    const appointments = await tx.selectFrom('appointment').selectAll().where('client_id', '=', client.id)
      .select(eb => [
        jsonArrayFrom(eb.selectFrom('appointment_service').selectAll()
          .whereRef('appointment_id', '=', 'appointment.id').orderBy('position')).as('services'),
        jsonObjectFrom(eb.selectFrom('payment').selectAll()
          .whereRef('appointment_id', '=', 'appointment.id')).as('payment')
      ]).orderBy('start_at').orderBy('id').execute()
    const { consent_at, ...profile } = client
    return { profile, appointments, consents: { booking: consent_at } }
  })
}

export async function anonymizeClient(db: Database, telegramId: number, now: Date) {
  await db.transaction().execute(async tx => {
    // Follow booking and contact merge lock order. A manual booking using this phone
    // either commits before the erasure or creates a new profile after it.
    const identity = String(telegramId)
    await sql`select pg_advisory_xact_lock(${identity}::bigint)`.execute(tx)
    const target = tx.selectFrom('client').select(['id', 'phone']).where('telegram_id', '=', identity)
    const contact = await target.executeTakeFirst()
    if (!contact) return
    if (contact.phone) await lockPhone(tx, contact.phone)
    const client = await target.forUpdate().executeTakeFirst()
    if (!client) return

    const visits = await appointmentQuery(tx).where('a.client_id', '=', client.id).orderBy('a.id')
      .forNoKeyUpdate('a').noWait().execute()
    const ownVisits = tx.selectFrom('appointment').select('id').where('client_id', '=', client.id)
    if (visits.length) {
      for (const visit of visits) {
        if (+visit.start_at <= +now || !active.includes(visit.status)) continue
        // Erasure is a client cancellation even within the usual cancellation window.
        const failed = visit.status === 'held' && ['pending', 'claimed'].includes(visit.payment_status)
        if (failed) {
          await tx.updateTable('payment').set({ status: 'failed', updated_at: now })
            .where('appointment_id', '=', visit.id).execute()
        }
        await tx.updateTable('staff_notification').set({ status: 'skipped' })
          .where('appointment_id', '=', visit.id).where('status', '=', 'pending').execute()
        await applyStatus(tx, visit, 'cancelled_by_client', null, now, undefined, failed ? 'failed' : visit.payment_status)
      }
      await tx.updateTable('appointment').set({
        client_comment: null, cancel_reason: null, start_param_source: null, idempotency_key: null, client_confirmed_at: null
      }).where('client_id', '=', client.id).execute()
      await tx.updateTable('payment').set({ external_ref: null }).where('appointment_id', 'in', ownVisits).execute()
    }

    await tx.updateTable('client').set({
      name: '—', phone: '', telegram_id: null, username: null, notes: null, pending_start_param: null,
      consent_at: null, phone_verified: false, bot_blocked: false, language_selected: false,
      language: 'uk', timezone: 'UTC'
    }).where('id', '=', client.id).execute()
    await tx.updateTable('audit_log').set({ actor_telegram_id: null }).where('actor_telegram_id', '=', identity).execute()
    await tx.insertInto('audit_log').values({
      entity_id: client.id, action: 'client.anonymized', created_at: now
    }).execute()
    // Ledger reads the current rows at delivery time and overwrites by ID,
    // including a client-only row when there are no appointments.
    await tx.insertInto('sync_outbox').values({ entity: 'client', entity_id: client.id, op: 'anonymize' }).execute()
    await tx.insertInto('sync_outbox').columns(['entity', 'entity_id', 'op'])
      .expression(ownVisits.clearSelect().select(eb => [
        eb.val('appointment').as('entity'), 'id as entity_id', eb.val('anonymize').as('op')
      ])).execute()
  })
}
