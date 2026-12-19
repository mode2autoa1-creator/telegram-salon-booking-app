import { expect, it, vi } from 'vitest'
import { bookingColumns, clientColumns, type LedgerEntry } from '../../src/ledger'
import { createLedgerSink, ledgerConfig } from '../../src/ledger-config'
import { fakeSheets } from '../support/fake-sheets'

const entry = (id: string, client = 'c'): LedgerEntry => ({
  appointment: [id, null, new Date('1970-01-01T00:00:00Z'), 0.5, null, null, '=literal', 'Cut', 30, 19.25],
  client: [client, '+380000000001', null]
})

it('authenticates once, batches raw numeric values and finds IDs moved by sorting', async () => {
  const first = [...Array<unknown>(23).fill('')]
  first[0] = 'old'
  first[22] = 'Owner note'
  const fake = fakeSheets({ Записи: [bookingColumns, first], Клиенты: [clientColumns], Сводка: [['=COUNTIFS(...)']] })
  await fake.sink.upsertBatch([entry('old'), entry('new'), entry('next', 'd')])
  const appointments = fake.sheets.get('Записи')!
  const clients = fake.sheets.get('Клиенты')!
  expect(appointments[1]!.slice(0, 10)).toEqual(['old', '', 25569, 0.5, '', '', '=literal', 'Cut', 30, 19.25])
  expect(appointments[1]![22]).toBe('Owner note')
  expect(appointments.slice(2).map(row => row[0])).toEqual(['new', 'next'])
  expect(clients.slice(1).map(row => row[0])).toEqual(['c', 'd'])
  expect(fake.requests.filter(r => r.url.pathname.endsWith(':append')).map(r => r.body.values.length)).toEqual([2, 2])
  ;[appointments[1], appointments[3]] = [appointments[3]!, appointments[1]!]
  const rows = await fake.sink.upsertBatch([entry('old')], new Map([['Записи:old', 2]]))
  expect(rows).toContainEqual({ sheet: 'Записи', id: 'old', row: 4 })
  expect(appointments[3]![22]).toBe('Owner note')
  expect(appointments).toHaveLength(4)
  expect(fake.requests.filter(r => r.url.hostname === 'oauth2.googleapis.com')).toHaveLength(1)
  expect(fake.requests.filter(r => r.url.pathname.endsWith('/values:batchUpdate')).map(r => r.body.data.length)).toEqual([1, 2])
  expect(fake.sheets.get('Сводка')).toEqual([['=COUNTIFS(...)']])
  expect(fake.requests.some(r => /USER_ENTERED/.test(r.url.href + JSON.stringify(r.body)))).toBe(false)
})

it('creates missing tabs with literal headers and explicit date types and rejects a mismatched existing header', async () => {
  const fake = fakeSheets({ Sheet1: [['keep']] })
  await fake.sink.upsert(entry('a'))
  expect([...fake.sheets.keys()]).toEqual(['Sheet1', 'Записи', 'Клиенты', 'Сводка'])
  expect(fake.sheets.get('Записи')![0]).toEqual(bookingColumns)
  expect(fake.sheets.get('Клиенты')![0]).toEqual(clientColumns)
  const operations = fake.requests.find(r => r.url.pathname.endsWith('fake-id:batchUpdate'))!.body.requests
  expect(operations.some((r: any) => r.repeatCell?.cell.userEnteredFormat.numberFormat.type === 'DATE')).toBe(true)
  expect(operations.some((r: any) => r.repeatCell?.cell.userEnteredFormat.numberFormat.type === 'TIME')).toBe(true)

  const bad = fakeSheets({ Записи: [['different heading']] })
  await expect(bad.sink.upsert(entry('a'))).rejects.toThrow(/unexpected headers in «Записи»/)
  expect(bad.requests.every(r => r.body === undefined)).toBe(true)
})

it('reports configuration issues without logging key paths or contents and defaults to local', async () => {
  expect(ledgerConfig({}).sink).toBe('local')
  expect(() => ledgerConfig({ LEDGER_SINK: 'google' })).toThrow(/GOOGLE_SHEETS_SPREADSHEET_ID/)
  expect(() => ledgerConfig({ LEDGER_SINK: 'google', GOOGLE_SHEETS_SPREADSHEET_ID: 'fake-id' })).toThrow(/GOOGLE_SERVICE_ACCOUNT_KEY_FILE/)
  await expect(createLedgerSink(ledgerConfig({
    LEDGER_SINK: 'google', GOOGLE_SHEETS_SPREADSHEET_ID: 'fake-id', GOOGLE_SERVICE_ACCOUNT_KEY_FILE: '/tmp/missing-key-test-example'
  }))).rejects.toThrow(/^GOOGLE_SERVICE_ACCOUNT_KEY_FILE must be a readable service account JSON with an RSA private key$/)
})

it('can replay a rate-limited batch after an append that committed before a 503', async () => {
  const fake = fakeSheets({ Записи: [bookingColumns], Клиенты: [clientColumns] })
  const first = [entry('a'), entry('b')]
  fake.failWith((path, written) => !written && path === '/values:batchGet'
    ? new Response('do not expose this OAuth token', { status: 429, headers: { 'Retry-After': '3' } }) : undefined)
  await expect(fake.sink.upsertBatch(first)).rejects.toMatchObject({ message: 'Google Sheets returned HTTP 429', retryAfterMs: 3000 })
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(Date.now() + 3100)
  let accepted = false
  fake.failWith((path, written) => written && !accepted && path.includes('Записи') && (accepted = true)
    ? new Response('sensitive upstream body', { status: 503 }) : undefined)
  try {
    await expect(fake.sink.upsertBatch(first)).rejects.toThrow(/^Google Sheets returned HTTP 503$/)
    expect(fake.sheets.get('Записи')!.slice(1).map(row => row[0])).toEqual(['a', 'b'])
    fake.failWith(undefined)
    await fake.sink.upsertBatch(first)
    expect(fake.sheets.get('Записи')!.slice(1).map(row => row[0])).toEqual(['a', 'b'])
    expect(fake.sheets.get('Клиенты')!.slice(1).map(row => row[0])).toEqual(['c'])
  } finally { vi.useRealTimers() }
})

it('appends below gaps and detects a header edit before the next write', async () => {
  const fake = fakeSheets({ Записи: [bookingColumns, [], ['last']], Клиенты: [clientColumns] })
  await fake.sink.upsert(entry('after'))
  const rows = fake.sheets.get('Записи')!
  expect(rows.slice(1).map(row => row[0])).toEqual([undefined, 'last', 'after'])
  rows[0]![2] = 'changed'
  await expect(fake.sink.upsert(entry('after'))).rejects.toThrow(/unexpected headers in «Записи»/)
  expect(rows).toHaveLength(4)
})
