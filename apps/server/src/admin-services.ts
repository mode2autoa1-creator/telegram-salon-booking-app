import { z } from 'zod'
import { ApiError, requireOwner, type Principal } from './access'
import { auditAdmin } from './admin-audit'
import type { Database } from './db'

const name = z.record(z.string().min(2).max(16), z.string().trim().min(1).max(150))
const description = z.record(z.string().min(2).max(16), z.string().trim().max(2000))
const duration = z.int().min(1).max(1440)
const price = z.int().min(0).max(100000000)
const fields = z.strictObject({
  name, description, duration_min: duration, buffer_min: z.int().min(0).max(1440), price_amount: price,
  deposit_type: z.enum(['none', 'fixed', 'percent']), deposit_value: price,
  sort_order: z.int().min(-2147483648).max(2147483647), is_active: z.boolean()
})
type Fields = z.infer<typeof fields>

function validDeposit({ deposit_type: type, deposit_value: value, price_amount: amount }: Pick<Fields, 'deposit_type' | 'deposit_value' | 'price_amount'>) {
  if (type === 'none') return value === 0
  return value > 0 && value <= (type === 'percent' ? 100 : amount)
}
export const newService = fields.extend({
  description: description.default({}), buffer_min: fields.shape.buffer_min.default(0),
  deposit_type: fields.shape.deposit_type.default('none'), deposit_value: price.default(0),
  sort_order: fields.shape.sort_order.default(0), is_active: z.boolean().default(true)
}).refine(validDeposit)
export const servicePatch = fields.partial().refine(v => Object.keys(v).length > 0).superRefine((v, ctx) => {
  const value = v.deposit_value
  if (value !== undefined && (
    (v.deposit_type === 'none' && value !== 0) ||
    (v.deposit_type === 'percent' && (value < 1 || value > 100)) ||
    (v.deposit_type === 'fixed' && (value < 1 || (v.price_amount !== undefined && value > v.price_amount)))
  )) ctx.addIssue({ code: 'custom', message: 'Invalid deposit' })
})
export const serviceStaff = z.array(z.strictObject({
  staffId: z.uuid().transform(id => id.toLowerCase()), priceOverride: price.nullable().optional(),
  durationOverride: duration.nullable().optional()
})).refine(rows => new Set(rows.map(r => r.staffId)).size === rows.length)

export async function listServices(db: Database, user: Principal) {
  requireOwner(user)
  const rows = await db.selectFrom('service').selectAll().orderBy('sort_order').orderBy('id').execute()
  const links = await db.selectFrom('staff_service').selectAll().orderBy('staff_id').execute()
  const byService = new Map<string, typeof links>()
  for (const link of links) {
    const group = byService.get(link.service_id) ?? []
    group.push(link)
    byService.set(link.service_id, group)
  }
  return { services: rows.map(row => ({
    ...row, staff: (byService.get(row.id) ?? []).map(link => ({
      staffId: link.staff_id, priceOverride: link.price_override, durationOverride: link.duration_override
    }))
  })) }
}

export async function saveService(db: Database, user: Principal, change: Partial<Fields>, now: Date, id?: string) {
  requireOwner(user)
  return db.transaction().execute(async tx => {
    const business = await tx.selectFrom('business').select(['default_language', 'enabled_languages'])
      .where('id', '=', 1).forShare().executeTakeFirstOrThrow()
    const previous = id ? await tx.selectFrom('service').selectAll().where('id', '=', id).forUpdate().executeTakeFirst() : null
    if (id && !previous) throw new ApiError(404, 'not_found')

    for (const translations of [change.name, change.description]) {
      if (translations && Object.keys(translations).some(lang => !business.enabled_languages.includes(lang)))
        throw new ApiError(400, 'invalid_request')
    }
    const data = previous ? { ...previous, ...change } : newService.parse(change)
    if (change.name && !change.name[business.default_language]) throw new ApiError(400, 'invalid_request')
    if (change.deposit_type !== undefined || change.deposit_value !== undefined || change.price_amount !== undefined) {
      const deposit_type = fields.shape.deposit_type.parse(data.deposit_type)
      if (!validDeposit({ ...data, deposit_type })) throw new ApiError(400, 'invalid_request')
    }
    const row = id
      ? await tx.updateTable('service').set(change).where('id', '=', id).returningAll().executeTakeFirstOrThrow()
      : await tx.insertInto('service').values(data).returningAll().executeTakeFirstOrThrow()
    await auditAdmin(tx, user, row.id, id ? 'service.updated' : 'service.created', now, Object.keys(change))
    return { service: row }
  })
}

export async function replaceServiceStaff(db: Database, user: Principal, id: string, staff: z.infer<typeof serviceStaff>, now: Date) {
  requireOwner(user)
  return db.transaction().execute(async tx => {
    const row = await tx.selectFrom('service').select('id').where('id', '=', id).forUpdate().executeTakeFirst()
    if (!row) throw new ApiError(404, 'not_found')
    if (staff.length) {
      const found = await tx.selectFrom('staff').select('id').where('id', 'in', staff.map(s => s.staffId)).execute()
      if (found.length !== staff.length) throw new ApiError(404, 'not_found')
    }
    await tx.deleteFrom('staff_service').where('service_id', '=', id).execute()
    const links = staff.map(s => ({
      service_id: id, staff_id: s.staffId, price_override: s.priceOverride ?? null, duration_override: s.durationOverride ?? null
    }))
    if (links.length) await tx.insertInto('staff_service').values(links).execute()
    await auditAdmin(tx, user, id, 'service.staff_replaced', now, ['staff'])
    return {
      staff: links.map(link => ({
        staffId: link.staff_id, priceOverride: link.price_override, durationOverride: link.duration_override
      }))
    }
  })
}
