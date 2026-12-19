import { generateKeyPairSync, verify } from 'node:crypto'
import { expect } from 'vitest'
import { GoogleSheetsSink } from '../../src/ledger-google'

const keys = generateKeyPairSync('rsa', { modulusLength: 2048 })
const email = 'ledger@example.invalid'
const copy = (rows: unknown[][]) => rows.map(row => [...row])
export function fakeSheets(initial: Record<string, unknown[][]>) {
  const sheets = new Map(Object.entries(initial).map(([name, rows]) => [name, copy(rows)]))
  const requests: { url: URL; body?: any }[] = []
  let fail: ((path: string, written: boolean) => Response | undefined) | undefined
  const fetcher: typeof fetch = async (input, init) => {
    const url = new URL(String(input))
    if (url.hostname === 'oauth2.googleapis.com') {
      requests.push({ url })
      const assertion = (init?.body as URLSearchParams).get('assertion')!
      const [header, claims, signature] = assertion.split('.') as [string, string, string]
      expect(verify('RSA-SHA256', Buffer.from(header + '.' + claims), keys.publicKey, Buffer.from(signature, 'base64url'))).toBe(true)
      expect(JSON.parse(Buffer.from(header, 'base64url').toString())).toMatchObject({ alg: 'RS256' })
      expect(JSON.parse(Buffer.from(claims, 'base64url').toString())).toMatchObject({
        iss: email, aud: url.href, scope: 'https://www.googleapis.com/auth/spreadsheets'
      })
      return Response.json({ access_token: 'fake-token', expires_in: 3600 })
    }
    expect(url.hostname).toBe('sheets.googleapis.com')
    expect(new Headers(init?.headers).get('Authorization')).toBe('Bearer fake-token')
    const path = decodeURIComponent(url.pathname.split('/v4/spreadsheets/fake-id')[1]!)
    const body = init?.body ? JSON.parse(String(init.body)) : undefined
    requests.push({ url, body })
    const failure = fail?.(path, false)
    if (failure) return failure
    if (!path) return Response.json({ sheets: [...sheets.keys()].map((title, sheetId) => ({ properties: { title, sheetId } })) })
    if (path === '/values:batchGet') {
      const valueRanges = url.searchParams.getAll('ranges').map(range => {
        const [, sheet, start, end] = range.match(/^'(.+)'!A(\d+):([A-Z]+)(?:\d+)?$/)!
        const rows = sheets.get(sheet!)!
        const values = start === '1' ? [rows[0]!.slice(0, end === 'U' ? 21 : 7)] : rows.slice(1).map(row => row.slice(0, 1))
        return { values }
      })
      return Response.json({ valueRanges })
    }
    if (path === ':batchUpdate') {
      const names = new Map<number, string>()
      for (const request of body.requests) {
        if (request.addSheet) {
          const { title, sheetId } = request.addSheet.properties
          names.set(sheetId, title)
          sheets.set(title, [])
        }
        if (request.updateCells) {
          const { start, rows } = request.updateCells
          sheets.set(names.get(start.sheetId)!, [rows[0].values.map((cell: any) => cell.userEnteredValue.stringValue)])
        }
      }
      return Response.json({})
    }
    if (path === '/values:batchUpdate') {
      expect(body.valueInputOption).toBe('RAW')
      for (const item of body.data) {
        const [, sheet, number, last] = item.range.match(/^'(.+)'!A(\d+):([A-Z]+)\d+$/)
        const rows = sheets.get(sheet)!
        const row = rows[Number(number) - 1]!
        row.splice(0, last === 'U' ? 21 : 7, ...item.values[0])
      }
      return Response.json({})
    }
    const [, sheet, anchor, last] = path.match(/^\/values\/'(.+)'!A(\d+):([A-Z]+)\d+:append$/)!
    expect(url.searchParams.get('valueInputOption')).toBe('RAW')
    expect(url.searchParams.get('insertDataOption')).toBe('OVERWRITE')
    const rows = sheets.get(sheet!)!
    const first = Number(anchor) + 1
    body.values.forEach((values: unknown[], i: number) => {
      const row = rows[first + i - 1] ?? []
      row.splice(0, last === 'U' ? 21 : 7, ...values)
      rows[first + i - 1] = row
    })
    return fail?.(path, true) ?? Response.json({ updates: { updatedRange: `'${sheet}'!A${first}:${last}${first + body.values.length - 1}` } })
  }
  return { sheets, requests, sink: new GoogleSheetsSink('fake-id', { email, key: keys.privateKey }, fetcher, 0),
    failWith: (handler: typeof fail) => { fail = handler } }
}

