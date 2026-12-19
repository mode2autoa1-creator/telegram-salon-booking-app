import { sql } from 'kysely'
import { z } from 'zod'
import { ApiError, requireTeam, type Principal } from './access'
import { auditAdmin } from './admin-audit'
import type { Database } from './db'
import { appointmentQuery } from './lifecycle'
import { views } from './views'

export const clientQuery = z.object({
  q: z.string().trim().max(100).optional(),
  limit: z.string().regex(/^\d{1,3}$/).transform(Number).pipe(z.int().min(1).max(100)).default(25),
  cursor: z.uuid().optional()
})
export const notesInput = z.strictObject({ notes: z.string().max(2000).nullable() })

function scopedClients(db: Database, user: Principal) {
  requireTeam(user)
  let clients = db.selectFrom('client as c')
  if (user.role === 'staff') {
    const staffId = user.staffId!
    clients = clients.where(eb => eb.exists(eb.selectFrom('appointment as a').select('a.id')
      .whereRef('a.client_id', '=', 'c.id').where('a.staff_id', '=', staffId)))
  }
  return clients
}

function clientSummary(db: Database, user: Principal) {
  return scopedClients(db, user).select([
    'c.id', 'c.name', 'c.phone', 'c.telegram_id as telegramId', 'c.username', 'c.notes', 'c.bot_blocked as botBlocked'
  ]).select(eb => {
    let visits = eb.selectFrom('appointment as a').whereRef('a.client_id', '=', 'c.id')
    if (user.role === 'staff') visits = visits.where('a.staff_id', '=', user.staffId!)
    const completed = visits.where('a.status', '=', 'completed')
    return [
      completed.select(sql<number>`count(*)::int`.as('n')).as('completedCount'),
      visits.where('a.status', '=', 'no_show').select(sql<number>`count(*)::int`.as('n')).as('noShowCount'),
      completed.select(eb => eb.fn.max('a.start_at').as('last')).as('lastVisitAt')
    ]
  })
}

export async function listClients(db: Database, user: Principal, input: z.infer<typeof clientQuery>) {
  let query = clientSummary(db, user).orderBy('c.id').limit(input.limit + 1)
  if (input.cursor) query = query.where('c.id', '>', input.cursor)
  if (input.q) {
    const search = '%' + input.q.replace(/[\\%_]/g, '\\$&') + '%'
    const username = '%' + input.q.replace(/^@/, '').replace(/[\\%_]/g, '\\$&') + '%'
    const phone = input.q.replace(/[ ()-]/g, '')
    query = query.where(eb => eb.or([
      eb('c.name', 'ilike', search),
      eb('c.phone', 'ilike', /^\+?\d+$/.test(phone) ? '%' + phone + '%' : search),
      eb('c.username', 'ilike', input.q === '@' ? search : username)
    ]))
  }
  const rows = await query.execute()
  const clients = rows.slice(0, input.limit)
  return { clients, nextCursor: rows.length > input.limit ? clients.at(-1)!.id : null }
}

export async function clientDetail(db: Database, user: Principal, id: string) {
  const client = await clientSummary(db, user).where('c.id', '=', id).executeTakeFirst()
  if (!client) throw new ApiError(404, 'not_found')
  let history = appointmentQuery(db).where('a.client_id', '=', id).orderBy('a.start_at', 'desc').orderBy('a.id')
  if (user.role === 'staff') history = history.where('a.staff_id', '=', user.staffId!)
  return { client, appointments: await views(db, await history.execute(), false) }
}

export async function updateClientNotes(db: Database, user: Principal, id: string, notes: string | null, now: Date) {
  return db.transaction().execute(async tx => {
    const eligible = scopedClients(tx, user).select('c.id').where('c.id', '=', id)
    const client = await tx.updateTable('client').set({ notes }).where('id', 'in', eligible)
      .where(eb => eb.or([eb('telegram_id', 'is not', null), eb('phone', '!=', '')]))
      .returning(['id', 'notes']).executeTakeFirst()
    if (!client) throw new ApiError(404, 'not_found')
    await auditAdmin(tx, user, id, 'client.notes_updated', now, ['notes'])
    return client
  })
}
