import { LedgerSyncError } from './ledger-errors'
import { resolve } from 'node:path'
import { root } from './config'
import { LocalFileSink } from './ledger'
import { GoogleSheetsSink, readGoogleCredentials } from './ledger-google'

export function ledgerTarget(env: NodeJS.ProcessEnv) {
  const sink = env.LEDGER_SINK ?? 'local'
  const maskPhones = env.LEDGER_MASK_PHONES === '1'
  if (sink === 'local') {
    const path = resolve(root, env.LEDGER_LOCAL_PATH || 'data/ledger.xlsx')
    return { sink, destination: 'local:' + path, path, maskPhones } as const
  }
  if (sink !== 'google') throw new LedgerSyncError('LEDGER_SINK must be local or google')
  const id = env.GOOGLE_SHEETS_SPREADSHEET_ID?.trim()
  if (!id || !/^[\w-]+$/.test(id)) throw new LedgerSyncError('GOOGLE_SHEETS_SPREADSHEET_ID is required and must be a spreadsheet ID')
  return { sink, destination: 'google:' + id, id, maskPhones } as const
}

export function ledgerConfig(env: NodeJS.ProcessEnv) {
  const target = ledgerTarget(env)
  if (target.sink === 'local') return target
  const keyFile = env.GOOGLE_SERVICE_ACCOUNT_KEY_FILE?.trim()
  if (!keyFile) throw new LedgerSyncError('GOOGLE_SERVICE_ACCOUNT_KEY_FILE is required for LEDGER_SINK=google')
  return { ...target, keyFile: resolve(root, keyFile) }
}

export async function createLedgerSink(config: ReturnType<typeof ledgerConfig>) {
  if (config.sink === 'local') return new LocalFileSink(config.path)
  return new GoogleSheetsSink(config.id, await readGoogleCredentials(config.keyFile))
}
