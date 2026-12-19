import { sql, type Transaction } from 'kysely'
import type { DB } from './database'
import type { Database } from './db'
import { ApiError } from './access'

type Tx = Transaction<DB>
type Contact = { name: string; phone: string; timezone: string; language: string }
export async function lockPhone(tx: Tx, phone: string) {
  await sql`select pg_advisory_xact_lock(71801, hashtext(${phone}))`.execute(tx)
}
export async function manualClient(tx: Tx, contact: Contact, username?: string) {
  await lockPhone(tx, contact.phone)
  const matching = await tx.selectFrom('client').select('id').where('phone', '=', contact.phone)
    .where(eb => eb.or([eb('telegram_id', 'is', null), eb('phone_verified', '=', true)]))
    .orderBy('phone_verified', 'desc').executeTakeFirst()
  return matching ?? await tx.insertInto('client').values({ ...contact, username }).returning('id').executeTakeFirstOrThrow()
}
export async function telegramClient(tx: Tx, telegramId: number, contact: Contact, now: Date) {
  const data = { ...contact, consent_at: now }
  return tx.insertInto('client').values({ ...data, telegram_id: telegramId })
    .onConflict(c => c.column('telegram_id').doUpdateSet({
      ...data, language: sql<string>`case when client.language_selected then client.language else excluded.language end`,
      phone_verified: sql<boolean>`client.phone_verified and client.phone = excluded.phone`
    })).returning(['id', 'pending_start_param']).executeTakeFirstOrThrow()
}

// Called only after the Telegram contact owner and phone have been verified.
export async function mergeVerifiedPhone(db: Database, telegramId: number, phone: string) {
  return db.transaction().execute(async tx => {
    await sql`select pg_advisory_xact_lock(${String(telegramId)}::bigint)`.execute(tx)
    await lockPhone(tx, phone)
    const matches = await tx.selectFrom('client').selectAll().where('phone', '=', phone)
      .where(eb => eb.or([eb('phone_verified', '=', true), eb('telegram_id', 'is', null)]))
      .orderBy('created_at').orderBy('id').forUpdate().execute()
    if (matches.some(c => c.telegram_id && c.telegram_id !== String(telegramId)))
      throw new ApiError(409, 'phone_already_linked')
    const telegram = await tx.selectFrom('client').selectAll().where('telegram_id', '=', String(telegramId)).forUpdate().executeTakeFirst()
    const target = telegram ?? matches[0]
    if (!target) throw new ApiError(404, 'not_found')
    for (const other of matches.filter(c => c.id !== target.id)) {
      await tx.updateTable('appointment').set({ client_id: target.id }).where('client_id', '=', other.id).execute()
      await tx.updateTable('audit_log').set({ actor_id: target.id }).where('actor_id', '=', other.id).execute()
      await tx.deleteFrom('client').where('id', '=', other.id).execute()
    }
    const visits = await tx.selectFrom('appointment').select(eb => eb.fn.countAll().as('n'))
      .where('client_id', '=', target.id).where('status', '=', 'no_show').executeTakeFirstOrThrow()
    await tx.updateTable('client').set({ telegram_id: telegramId, phone, phone_verified: true, no_show_count: Number(visits.n) })
      .where('id', '=', target.id).execute()
    const appointments = await tx.selectFrom('appointment').select('id').where('client_id', '=', target.id).execute()
    if (appointments.length) await tx.insertInto('sync_outbox').values(appointments.map(a => ({
      entity: 'appointment', entity_id: a.id, op: 'update'
    }))).execute()
    return target.id
  })
}
