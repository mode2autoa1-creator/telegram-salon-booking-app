import type { Principal } from './access'
import type { Database } from './db'

export async function auditAdmin(db: Database, user: Principal, entityId: string, action: string, now: Date, fields: string[]) {
  await db.insertInto('audit_log').values({
    entity_id: entityId, action, actor_telegram_id: user.telegramId, created_at: now, details: { fields }
  }).execute()
}
