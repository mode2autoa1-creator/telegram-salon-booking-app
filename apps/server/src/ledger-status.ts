import { requireOwner, type Principal } from './access'
import type { Database } from './db'
import { ledgerConfig, ledgerTarget } from './ledger-config'
import { safeLedgerError } from './ledger-errors'

export async function ledgerStatus(db: Database, user: Principal, env: NodeJS.ProcessEnv, startupError: string | null) {
  requireOwner(user)
  let target: ReturnType<typeof ledgerTarget> | undefined
  let configError: string | null = null
  try {
    target = ledgerTarget(env)
    ledgerConfig(env)
  } catch (error) { configError = safeLedgerError(error) }

  const [queue, state] = await Promise.all([
    db.selectFrom('sync_outbox').select(eb => [
      eb.fn.countAll().as('pending'),
      eb.fn.countAll().filterWhere('attempts', '>', 0).as('errors')
    ]).where('status', '=', 'pending').executeTakeFirstOrThrow(),
    target && db.selectFrom('ledger_sync_state').selectAll().where('destination', '=', target.destination).executeTakeFirst()
  ])
  const configurationError = startupError ?? configError
  return {
    sink: target?.sink ?? (env.LEDGER_SINK === 'google' ? 'google' : null),
    lastSuccessAt: state?.last_success_at ?? null,
    pending: Number(queue.pending),
    errors: Number(queue.errors),
    lastError: configurationError ?? state?.last_error ?? null,
    lastErrorAt: configurationError ? null : state?.last_error_at ?? null,
    spreadsheetUrl: target?.sink === 'google' ? `https://docs.google.com/spreadsheets/d/${target.id}/edit` : null,
    localPath: target?.sink === 'local' ? target.path : null
  }
}
