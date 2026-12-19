import { sql } from 'kysely'
import { initialStatus, type BookingInput, type Receipt, type Slot } from '@app/shared'
import { queueStaffEvent, reminders } from './events'
import { lockStaff } from './access'
import { telegramClient } from './clients'
import { availability } from './availability'
import type { Database } from './db'

export class SlotTaken extends Error {
  constructor(readonly slots: Slot[]) { super('slot_taken') }
}
export class InvalidLanguage extends Error { }

export async function book(db: Database, identity: number, input: BookingInput, clock: () => Date) {
  return db.transaction().execute(async tx => {
    // Serialize retries for one identity. Different clients compete through EXCLUDE.
    await sql`select pg_advisory_xact_lock(${String(identity)}::bigint)`.execute(tx)
    const previous = await tx.selectFrom('appointment as a').innerJoin('client as c', 'c.id', 'a.client_id')
      .innerJoin('sync_outbox as o', 'o.entity_id', 'a.id').select('o.payload')
      .where('o.entity', '=', 'appointment').where('o.op', '=', 'create')
      .where('c.telegram_id', '=', String(identity)).where('a.idempotency_key', '=', input.idempotency_key).executeTakeFirst()
    if (previous) return { created: false, receipt: previous.payload as unknown as Receipt }

    const target = new Date(input.startAt)
    const now = clock()
    let choices = await availability(tx, input.serviceIds, input.staffId, target, now)
    if (!choices.business.enabled_languages.includes(input.language)) throw new InvalidLanguage()
    const contact = { name: input.name, phone: input.phone, timezone: input.timezone, language: input.language, consent_at: now }
    const client = await telegramClient(tx, identity, contact, now)
    while (true) {
      let slot = choices.slots.find(s => s.startAt === target.toISOString())
      if (!slot) throw new SlotTaken(choices.slots)
      await sql`savepoint try_staff`.execute(tx)
      let id: string
      let status: Receipt['status']
      let holdExpiresAt: string | null
      let settings = choices.settings
      try {
        // Serialize inserts for this candidate. Concurrent GiST checks can otherwise
        // wait on each other's uncommitted tuples. Rollback releases this row lock.
        await lockStaff(tx, slot.staff.id)
        // A schedule or activation change may have committed while we waited for the staff lock.
        const current = await availability(tx, input.serviceIds, slot.staff.id, target, now)
        if (!current.business.enabled_languages.includes(input.language)) throw new InvalidLanguage()
        const available = current.slots.find(s => s.startAt === target.toISOString())
        if (!available) {
          await sql`rollback to savepoint try_staff`.execute(tx)
          await sql`release savepoint try_staff`.execute(tx)
          choices = await availability(tx, input.serviceIds, input.staffId, target, clock())
          continue
        }
        slot = available
        settings = current.settings
        status = initialStatus(settings.auto_confirm, slot.depositRequired)
        holdExpiresAt = status === 'held' ? new Date(+now + settings.hold_minutes * 60000).toISOString() : null
        const source = input.startParam ?? client.pending_start_param
        const tag = source ? source.slice(4) : undefined
        const channel = tag ? (['instagram', 'phone', 'walk_in', 'miniapp'].includes(tag) ? tag : 'other') : 'miniapp'
        const row = await tx.insertInto('appointment').values({
          staff_id: slot.staff.id, client_id: client.id, start_at: slot.startAt,
          end_at: slot.endAt, occupied_end: slot.occupiedEnd, buffer_min: slot.bufferMin, source: 'miniapp', channel,
          created_at: now, updated_at: now, status_changed_at: now,
          start_param_source: source, status, price_total: slot.priceTotal, currency: slot.currency,
          deposit_required: slot.depositRequired, payment_status: slot.depositRequired ? 'pending' : 'none', hold_expires_at: holdExpiresAt,
          client_comment: input.comment ?? null, idempotency_key: input.idempotency_key
        }).returning('id').executeTakeFirstOrThrow()
        id = row.id
      } catch (err) {
        const pgError = err as { code?: string; constraint?: string }
        if (pgError.code !== '23P01' || pgError.constraint !== 'appointment_staff_time') throw err
        await sql`rollback to savepoint try_staff`.execute(tx)
        await sql`release savepoint try_staff`.execute(tx)
        choices = await availability(tx, input.serviceIds, input.staffId, target, clock())
        continue
      }
      await tx.insertInto('appointment_service').values(slot.segments.map((s, position) => ({
        appointment_id: id,
        service_id: s.serviceId, name_snapshot: s.name, price_snapshot: s.price, duration_snapshot: s.durationMin, position
      }))).execute()
      if (slot.depositRequired) await tx.insertInto('payment').values({
        appointment_id: id, amount: slot.depositRequired, currency: slot.currency, status: 'pending', created_at: now, updated_at: now
      }).execute()
      await reminders(tx, id, target, settings.reminder_offsets_min, now)
      const receipt: Receipt = { ...slot, id, status, holdExpiresAt }
      await tx.insertInto('sync_outbox').values({
        entity: 'appointment', entity_id: id, op: 'create',
        payload: sql`${JSON.stringify(receipt)}::jsonb`
      }).execute()
      if (client.pending_start_param) await tx.updateTable('client').set({ pending_start_param: null })
        .where('id', '=', client.id).execute()
      await tx.insertInto('audit_log').values({ actor_id: client.id, entity_id: id, action: 'appointment.created' }).execute()
      await queueStaffEvent(tx, id, 'created', now)
      return { created: true, receipt }
    }
  })
}
