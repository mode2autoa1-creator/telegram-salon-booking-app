import { expireNext } from './lifecycle'
import type { Database } from './db'
import type { Notifier } from './notifier'

/** Expires due holds and silent pending bookings. Safe to run from several processes (SKIP LOCKED) and repeatedly. */
export async function sweepExpired(db: Database, notifier: Notifier, now: Date) {
  let count = 0
  for (;;) {
    const change = await expireNext(db, now)
    if (!change) return count
    count++
    notifier.changed({ ...change, status: change.status })
  }
}
