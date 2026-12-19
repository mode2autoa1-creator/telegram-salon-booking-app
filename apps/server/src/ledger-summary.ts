import type ExcelJS from 'exceljs'

const column = (letter: string) => `'Записи'!$${letter}:$${letter}`
const completed = `${column('N')},"completed"`
const noShow = `${column('N')},"no_show"`
const metrics = ['Записи', 'Завершено', 'Неявки', 'Доля неявок', 'Доход (completed)']

export function writeSummary(sheet: ExcelJS.Worksheet, appointments: ExcelJS.Worksheet) {
  const months = new Set<number>()
  const staff = new Set<string>()
  const services = new Set<string>()
  appointments.eachRow((row, index) => {
    if (index === 1 || !row.getCell(1).value) return
    const date = row.getCell(3).value
    if (date instanceof Date) months.add(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1))
    const name = row.getCell(7).value
    if (typeof name === 'string' && name) staff.add(name)
    const list = row.getCell(8).value
    if (typeof list === 'string') for (const service of list.split(' + ')) if (service) services.add(service)
  })

  sheet.spliceRows(1, sheet.rowCount)
  const group = (title: string, keys: (Date | string)[], criteria: (ref: string) => string[]) => {
    const header = sheet.addRow([title, ...metrics])
    header.font = { bold: true }
    for (const key of keys) {
      const row = sheet.addRow([key])
      const ref = `$A${row.number}`
      const ranges = criteria(ref)
      const counts = (extra: string) => ranges.map(range => `COUNTIFS(${range}${extra})`).join('+')
      row.getCell(2).value = { formula: counts('') }
      row.getCell(3).value = { formula: counts(`,${completed}`) }
      row.getCell(4).value = { formula: counts(`,${noShow}`) }
      row.getCell(5).value = { formula: `IFERROR(D${row.number}/(C${row.number}+D${row.number}),0)` }
      row.getCell(5).numFmt = '0.0%'
      row.getCell(6).value = { formula: ranges.map(range => `SUMIFS(${column('J')},${range},${completed})`).join('+') }
      row.getCell(6).numFmt = '#,##0.00'
      if (key instanceof Date) row.getCell(1).numFmt = 'yyyy-mm'
    }
    sheet.addRow([])
  }

  const escaped = (ref: string) => `SUBSTITUTE(SUBSTITUTE(SUBSTITUTE(${ref},"~","~~"),"*","~*"),"?","~?")`
  group('Месяц', [...months].sort((a, b) => a - b).map(month => new Date(month)),
    ref => [`${column('C')},">="&${ref},${column('C')},"<"&DATE(YEAR(${ref}),MONTH(${ref})+1,1)`])
  group('Мастер', [...staff].sort(), ref => [`${column('G')},"="&${escaped(ref)}`])
  group('Услуга', [...services].sort(), ref => {
    // Exclude the earlier matches from each pattern so a repeated service counts once.
    const servicesColumn = column('H')
    const name = escaped(ref)
    const patterns = [name, `${name}&" + *"`, `"* + "&${name}`, `"* + "&${name}&" + *"`]
    return patterns.map((pattern, index) => [
      `${servicesColumn},"="&(${pattern})`,
      ...patterns.slice(0, index).map(previous => `${servicesColumn},"<>"&(${previous})`)
    ].join(','))
  })
  sheet.getColumn(1).width = 32
  metrics.forEach((_, index) => { sheet.getColumn(index + 2).width = 23 })
}
