export class LedgerSyncError extends Error {
  constructor(message: string, readonly retryAfterMs = 0) { super(message) }
}

export function safeLedgerError(error: unknown) {
  return error instanceof LedgerSyncError ? error.message : 'Ledger synchronization failed'
}
