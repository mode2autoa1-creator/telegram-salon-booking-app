import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import ExcelJS from 'exceljs'
import { expect, it } from 'vitest'
import { LocalFileSink } from '../../src/ledger'
it('reopens real XLSX, upserts both IDs, preserves owner notes and leaves no temporary file', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'stage0-ledger-'))
  const path = join(dir, 'data', 'ledger.xlsx')
  const sink = new LocalFileSink(path)
  try {
    const entry = { appointment: ['a', new Date(0), new Date(0), 0.5], client: ['c', 'Demo'] }
    await sink.upsert(entry)
    const first = new ExcelJS.Workbook()
    await first.xlsx.readFile(path)
    first.getWorksheet('Записи')!.getCell('Z2').value = 'Owner note'
    await first.xlsx.writeFile(path)
    await sink.upsert({ ...entry, client: ['c', 'Demo 2'] })
    const result = new ExcelJS.Workbook()
    await result.xlsx.readFile(path)
    expect(result.worksheets.map(s => s.name)).toEqual(['Записи', 'Клиенты', 'Сводка'])
    expect(result.worksheets.slice(0, 2).map(s => s.rowCount)).toEqual([2, 2])
    expect(result.worksheets[0]!.getCell('Z2').value).toBe('Owner note')
    expect(result.worksheets[1]!.getCell('B2').value).toBe('Demo 2')
    expect(await readdir(join(dir, 'data'))).toEqual(['ledger.xlsx'])
    await writeFile(path, 'unreadable')
    await expect(sink.upsert(entry)).rejects.toThrow()
    expect(await readFile(path, 'utf8')).toBe('unreadable')
  } finally { await rm(dir, { recursive: true, force: true }) }
})

it('builds monthly, staff and individual service formulas using the exported booking data', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ledger-summary-'))
  try {
    const sink = new LocalFileSink(join(dir, 'ledger.xlsx'))
    const data = [
      ['a', 0, 'Ada', 'Cut + Color', 50, 'completed'],
      ['b', 0, 'Ada', 'Cut', 30, 'no_show'],
      ['c', 1, 'Bea', 'Haircut', 40, 'completed'],
      ['d', 0, 'Bea', 'Color + Cut + Cut', 100, 'cancelled_by_staff']
    ] as const
    for (const [id, month, staff, services, price, status] of data) {
      await sink.upsert({
        appointment: [id, null, new Date(Date.UTC(2026, month, 15)), 0.5, null, null, staff, services, 30, price, 'EUR', null, null, status],
        client: ['c']
      })
    }
    const book = new ExcelJS.Workbook()
    await book.xlsx.readFile(sink.path)
    const summary = book.getWorksheet('Сводка')!
    const bookings = book.getWorksheet('Записи')!.getRows(2, 4)!
    const expected = (rows: ExcelJS.Row[]) => {
      const completed = rows.filter(row => row.getCell('N').value === 'completed')
      const noShows = rows.filter(row => row.getCell('N').value === 'no_show')
      return [rows.length, completed.length, noShows.length, noShows.length / (completed.length + noShows.length),
        completed.reduce((sum, row) => sum + Number(row.getCell('J').value), 0)]
    }
    expect(expected(bookings.filter(r => (r.getCell('C').value as Date).getUTCMonth() === 0))).toEqual([3, 1, 1, 0.5, 50])
    expect(expected(bookings.filter(r => r.getCell('G').value === 'Ada'))).toEqual([2, 1, 1, 0.5, 50])
    expect(expected(bookings.filter(r => String(r.getCell('H').value).split(' + ').includes('Cut')))).toEqual([3, 1, 1, 0.5, 50])
    const formula = (key: string, col: string) => {
      const index = summary.getColumn(1).values.findIndex(value => value === key)
      return summary.getRow(index).getCell(col).formula
    }
    expect(summary.getCell('B2').formula).toBe('COUNTIFS(\'Записи\'!$C:$C,">="&$A2,\'Записи\'!$C:$C,"<"&DATE(YEAR($A2),MONTH($A2)+1,1))')
    expect(summary.getCell('E2').formula).toBe('IFERROR(D2/(C2+D2),0)')
    expect(formula('Ada', 'F')).toMatch(/SUMIFS\('Записи'!\$J:\$J,'Записи'!\$G:\$G,.*'Записи'!\$N:\$N,"completed"\)/)
    expect(formula('Cut', 'D')?.match(/COUNTIFS\('Записи'!\$H:\$H/g)).toHaveLength(4)
    expect(formula('Cut', 'D')).toContain('"no_show"')
    expect(formula('Cut', 'F')).toContain('"<>"')
  } finally { await rm(dir, { recursive: true, force: true }) }
})
