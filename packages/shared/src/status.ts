export const statuses = ['held', 'pending', 'confirmed', 'completed', 'no_show',
  'cancelled_by_client', 'cancelled_by_staff', 'expired'] as const
export type AppointmentStatus = typeof statuses[number]
export type Actor = 'client' | 'staff' | 'owner' | 'worker'
const team = ['staff', 'owner'] as const
const cancellations = { cancelled_by_client: ['client'], cancelled_by_staff: team } as const

export const transitions: Record<AppointmentStatus, Partial<Record<AppointmentStatus, readonly Actor[]>>> = {
  held: { ...cancellations, confirmed: team, pending: team, expired: ['worker'] },
  pending: { ...cancellations, confirmed: team, expired: ['worker'] },
  confirmed: { ...cancellations, completed: team, no_show: team },
  completed: { no_show: team },
  no_show: { completed: team },
  cancelled_by_client: {}, cancelled_by_staff: {}, expired: {}
}

export interface TransitionContext {
  now: Date
  startAt: Date
  paymentStatus?: string
  correctionHours?: number
  autoConfirm?: boolean
  rescheduling?: boolean
}
export function canTransition(from: AppointmentStatus, to: AppointmentStatus, actor: Actor, ctx: TransitionContext): boolean {
  if (from === 'confirmed' && to === 'pending' && ctx.rescheduling)
    return actor === 'client' && ctx.autoConfirm === false
  if (!transitions[from][to]?.includes(actor)) return false
  if (from === 'held' && to === 'expired') return ctx.paymentStatus !== 'claimed'
  if (from === 'held' && to === 'pending') return ctx.autoConfirm === false
  if (to === 'completed' || to === 'no_show') {
    const elapsed = +ctx.now - +ctx.startAt
    return elapsed >= 0 && (from === 'confirmed' || elapsed <= (ctx.correctionHours ?? 48) * 3600000)
  }
  return true
}
