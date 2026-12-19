import { expect, it } from 'vitest'
import { canTransition, statuses, type AppointmentStatus, type Actor } from '../src/status'

// Independent transcription of D-006. Check every actor even for an allowed edge.
const expected: Record<AppointmentStatus, string[]> = {
  held: ['confirmed', 'pending', 'expired', 'cancelled_by_client', 'cancelled_by_staff'],
  pending: ['confirmed', 'expired', 'cancelled_by_client', 'cancelled_by_staff'],
  confirmed: ['completed', 'no_show', 'cancelled_by_client', 'cancelled_by_staff'],
  completed: ['no_show'], no_show: ['completed'], expired: [], cancelled_by_client: [], cancelled_by_staff: []
}
const ctx = { startAt: new Date(0), now: new Date(0), autoConfirm: false }
for (const from of statuses) it.each(statuses)(from + ' → %s', to => {
  const actors: Actor[] = to === 'cancelled_by_client' ? ['client'] : to === 'expired' ? ['worker'] : ['staff', 'owner']
  for (const role of ['client', 'worker', 'staff', 'owner'] as const)
    expect(canTransition(from, to, role, ctx)).toBe(expected[from].includes(to) && actors.includes(role))
})
it.each(['completed', 'no_show'] as const)('guards start and inclusive correction deadline for %s', to => {
  const other = to === 'completed' ? 'no_show' : 'completed'
  expect(canTransition('confirmed', to, 'staff', { ...ctx, now: new Date(-1) })).toBe(false)
  for (const actor of ['staff', 'owner'] as const) {
    expect(canTransition(other, to, actor, { ...ctx, now: new Date(48 * 3600000) })).toBe(true)
    expect(canTransition(other, to, actor, { ...ctx, now: new Date(48 * 3600000 + 1) })).toBe(false)
  }
})
it('guards payment claims, waived deposits and client rescheduling', () => {
  expect(canTransition('held', 'expired', 'worker', { ...ctx, paymentStatus: 'claimed' })).toBe(false)
  expect(canTransition('held', 'pending', 'owner', { ...ctx, autoConfirm: true })).toBe(false)
  for (const actor of ['staff', 'owner', 'client', 'worker'] as const)
    for (const autoConfirm of [true, false])
      expect(canTransition('confirmed', 'pending', actor, { ...ctx, autoConfirm, rescheduling: true }))
        .toBe(actor === 'client' && !autoConfirm)
})
