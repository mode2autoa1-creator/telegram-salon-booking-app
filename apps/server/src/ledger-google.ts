import { createPrivateKey, sign, type KeyObject } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { setTimeout as delay } from 'node:timers/promises'
import { LedgerSyncError } from './ledger-errors'
import { bookingColumns, clientColumns, sheetRowKey, type Cells, type LedgerEntry, type LedgerSheet, type LedgerSink, type SheetRow } from './ledger'

const tokenUrl = 'https://oauth2.googleapis.com/token'
const sheetDefinitions = [
  { name: 'Записи', headers: bookingColumns, last: 'U', dates: [1, 2, 3, 20] },
  { name: 'Клиенты', headers: clientColumns, last: 'G', dates: [6] }
] as const
type SheetDefinition = typeof sheetDefinitions[number]
const range = (sheet: string, cells: string) => `'${sheet}'!${cells}`
const headerRange = (sheet: SheetDefinition) => range(sheet.name, `A1:${sheet.last}1`)
const epoch = Date.UTC(1899, 11, 30)
const value = (cell: Cells[number]) => cell instanceof Date ? (+cell - epoch) / 86400000 : cell ?? ''
const encode = (data: unknown) => Buffer.from(JSON.stringify(data)).toString('base64url')

export async function readGoogleCredentials(path: string) {
  try {
    const { client_email: email, private_key: pem } = JSON.parse(await readFile(path, 'utf8'))
    if (typeof email !== 'string' || !email || typeof pem !== 'string') throw new Error()
    const key = createPrivateKey(pem)
    if (key.asymmetricKeyType !== 'rsa') throw new Error()
    return { email, key }
  } catch {
    throw new LedgerSyncError('GOOGLE_SERVICE_ACCOUNT_KEY_FILE must be a readable service account JSON with an RSA private key')
  }
}

export class GoogleSheetsSink implements LedgerSink {
  readonly destination: string
  private readonly baseUrl: string
  private token?: { text: string; expiresAt: number }
  private initialized = false
  private nextRequestAt = 0

  constructor(id: string, private readonly credentials: { email: string; key: KeyObject },
    private readonly fetcher: typeof fetch = fetch, private readonly requestIntervalMs = 1100) {
    this.baseUrl = 'https://sheets.googleapis.com/v4/spreadsheets/' + encodeURIComponent(id)
    this.destination = 'google:' + id
  }

  private async request<T>(url: string, init: RequestInit, service: string): Promise<T> {
    let response: Response
    try {
      response = await this.fetcher(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(15000) })
    } catch {
      throw new LedgerSyncError(service + ' request failed')
    }
    if (!response.ok) {
      const retry = response.headers.get('Retry-After')
      const seconds = retry === null ? 0 : Number(retry)
      const retryAfterMs = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(retry!) - Date.now()
      const wait = Number.isFinite(retryAfterMs) ? Math.max(0, retryAfterMs) : 0
      if (response.status === 429 || response.status >= 500) this.nextRequestAt = Math.max(this.nextRequestAt, Date.now() + wait)
      // Response bodies can contain echoed input. Report only the service and status.
      throw new LedgerSyncError(`${service} returned HTTP ${response.status}`, wait)
    }
    try { return await response.json() as T } catch { throw new LedgerSyncError(service + ' returned invalid JSON') }
  }

  private async accessToken() {
    if (this.token && this.token.expiresAt > Date.now() + 30000) return this.token.text
    const iat = Math.floor(Date.now() / 1000)
    const unsigned = encode({ alg: 'RS256', typ: 'JWT' }) + '.' + encode({
      iss: this.credentials.email, scope: 'https://www.googleapis.com/auth/spreadsheets', aud: tokenUrl, iat, exp: iat + 3600
    })
    const assertion = unsigned + '.' + sign('RSA-SHA256', Buffer.from(unsigned), this.credentials.key).toString('base64url')
    const body = new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion })
    const token = await this.request<{ access_token?: string; expires_in?: number }>(tokenUrl, { method: 'POST', body }, 'Google OAuth')
    if (!token.access_token || !Number.isFinite(token.expires_in) || token.expires_in! <= 0) {
      throw new LedgerSyncError('Google OAuth returned an invalid access token')
    }
    this.token = { text: token.access_token, expiresAt: iat * 1000 + token.expires_in! * 1000 }
    return this.token.text
  }

  private async sheets<T>(path: string, body?: unknown): Promise<T> {
    const wait = this.nextRequestAt - Date.now()
    if (wait > 0) await delay(wait)
    const token = await this.accessToken()
    this.nextRequestAt = Date.now() + this.requestIntervalMs
    try {
      return await this.request<T>(this.baseUrl + path, {
        method: body === undefined ? 'GET' : 'POST',
        headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body)
      }, 'Google Sheets')
    } catch (error) {
      if (error instanceof LedgerSyncError && error.message === 'Google Sheets returned HTTP 401') this.token = undefined
      throw error
    }
  }

  private async readRanges(ranges: string[]) {
    const params = new URLSearchParams({ valueRenderOption: 'FORMULA' })
    for (const item of ranges) params.append('ranges', item)
    const result = await this.sheets<{ valueRanges: { values?: unknown[][] }[] }>('/values:batchGet?' + params)
    if (result.valueRanges?.length !== ranges.length) throw new LedgerSyncError('Google Sheets returned incomplete ranges')
    return result.valueRanges.map(item => item.values ?? [])
  }

  private checkHeaders(managed: readonly SheetDefinition[], headers: unknown[][][]) {
    managed.forEach((sheet, index) => {
      if (!sheet.headers.every((header, i) => header === headers[index]?.[0]?.[i])) {
        throw new LedgerSyncError(`Google Sheets: unexpected headers in «${sheet.name}» (A1:${sheet.last}1)`)
      }
    })
  }

  private async init() {
    if (this.initialized) return
    const metadata = await this.sheets<{ sheets: { properties: { title: string; sheetId: number } }[] }>('?fields=sheets(properties(sheetId,title))')
    const existing = new Set(metadata.sheets.map(sheet => sheet.properties.title))
    const managed = sheetDefinitions.filter(sheet => existing.has(sheet.name))
    if (managed.length) {
      this.checkHeaders(managed, await this.readRanges(managed.map(headerRange)))
    }

    let sheetId = 0
    const used = new Set(metadata.sheets.map(sheet => sheet.properties.sheetId))
    const requests: unknown[] = []
    for (const name of [...sheetDefinitions.map(sheet => sheet.name), 'Сводка']) {
      if (existing.has(name)) continue
      while (used.has(sheetId)) sheetId++
      const id = sheetId++
      requests.push({ addSheet: { properties: { title: name, sheetId: id, gridProperties: { frozenRowCount: 1 } } } })
      const sheet = sheetDefinitions.find(sheet => sheet.name === name)
      if (!sheet) continue
      requests.push({ updateCells: {
        start: { sheetId: id, rowIndex: 0, columnIndex: 0 },
        rows: [{ values: sheet.headers.map(header => ({ userEnteredValue: { stringValue: header } })) }],
        fields: 'userEnteredValue'
      } })
      for (const col of sheet.dates) {
        const date = name === 'Записи' && col === 2
        const time = name === 'Записи' && col === 3
        requests.push({ repeatCell: {
          range: { sheetId: id, startRowIndex: 1, startColumnIndex: col, endColumnIndex: col + 1 },
          cell: { userEnteredFormat: { numberFormat: date ? { type: 'DATE', pattern: 'yyyy-mm-dd' }
            : time ? { type: 'TIME', pattern: 'hh:mm' } : { type: 'DATE_TIME', pattern: 'yyyy-mm-dd hh:mm:ss' } } },
          fields: 'userEnteredFormat.numberFormat'
        } })
      }
    }
    if (requests.length) await this.sheets(':batchUpdate', { requests })
    this.initialized = true
  }

  async upsert(entry: LedgerEntry) { await this.upsertBatch([entry]) }

  async upsertBatch(entries: LedgerEntry[], hints?: ReadonlyMap<string, number>): Promise<SheetRow[]> {
    await this.init()
    if (!entries.length) return []
    const headersAndIds = await this.readRanges([
      ...sheetDefinitions.map(headerRange), ...sheetDefinitions.map(sheet => range(sheet.name, 'A2:A'))
    ])
    this.checkHeaders(sheetDefinitions, headersAndIds)
    const ids = headersAndIds.slice(sheetDefinitions.length)
    const updates: { range: string; values: ReturnType<typeof value>[][] }[] = []
    const rows: SheetRow[] = []
    const missing = new Map<LedgerSheet, Map<string, Cells>>()
    for (const [index, sheet] of sheetDefinitions.entries()) {
      const position = new Map<unknown, number>()
      ids[index]!.forEach(([id], index) => { if (id && !position.has(id)) position.set(id, index + 2) })
      const desired = new Map<string, Cells>()
      for (const entry of entries) {
        const cells = index === 0 ? entry.appointment : entry.client
        if (cells) desired.set(String(cells[0]), cells)
      }
      for (const [id, cells] of desired) {
        const hint = hints?.get(sheetRowKey(sheet.name, id))
        const row = hint !== undefined && ids[index]![hint - 2]?.[0] === id ? hint : position.get(id)
        if (row === undefined) {
          const pending = missing.get(sheet.name) ?? new Map<string, Cells>()
          pending.set(id, cells)
          missing.set(sheet.name, pending)
        } else {
          updates.push({ range: range(sheet.name, `A${row}:${sheet.last}${row}`), values: [sheet.headers.map((_, i) => value(cells[i] ?? null))] })
          rows.push({ sheet: sheet.name, id, row })
        }
      }
    }
    if (updates.length) await this.sheets('/values:batchUpdate', { valueInputOption: 'RAW', data: updates })
    for (const [index, sheet] of sheetDefinitions.entries()) {
      const pending = missing.get(sheet.name)
      if (!pending?.size) continue
      const values = [...pending.values()].map(cells => sheet.headers.map((_, i) => value(cells[i] ?? null)))
      // Anchor to the last known ID so blank gaps in column A cannot make append
      // overwrite a booking in a later section of the sheet.
      const anchor = ids[index]!.findLastIndex(row => Boolean(row[0])) + 2
      const path = '/values/' + encodeURIComponent(range(sheet.name, `A${anchor}:${sheet.last}${anchor}`))
      const result = await this.sheets<{ updates?: { updatedRange?: string } }>(
        path + ':append?valueInputOption=RAW&insertDataOption=OVERWRITE', { values })
      const start = Number(result.updates?.updatedRange?.match(/!A(\d+)(?::|$)/)?.[1])
      if (!start || start < 2) throw new LedgerSyncError('Google Sheets returned an invalid append range')
      let row = start
      for (const id of pending.keys()) rows.push({ sheet: sheet.name, id, row: row++ })
    }
    return rows
  }
}
