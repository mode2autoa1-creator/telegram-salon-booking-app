// Builds the Ukrainian presentation layer (Дашборд, Журнал, Довідник) on top of the technical ledger sheets.
// Idempotent: rewrites these three sheets and recreates the dashboard charts; never touches «Записи», «Клиенты», «Сводка».
// Usage: pnpm demo sheet:layout   (needs LEDGER_SINK=google, the service account key and the demo sheet shared with it)
import { api } from './demo-sheet-api.mjs'
const DASH = 100, JOUR = 101, REF = 102
const J = "'Журнал'!", R = "'Довідник'!"
const cell = v => v === null || v === undefined ? {} : typeof v === 'number' ? { userEnteredValue: { numberValue: v } }
  : typeof v === 'string' && v.startsWith('=') ? { userEnteredValue: { formulaValue: v } } : { userEnteredValue: { stringValue: String(v) } }
const rowsOf = grid => grid.map(r => ({ values: r.map(cell) }))
const range = (sheetId, r1, c1, r2, c2) => ({ sheetId, startRowIndex: r1 - 1, endRowIndex: r2, startColumnIndex: c1, endColumnIndex: c2 + 1 }) // 1-based rows, 0-based cols, inclusive ends
const write = (sheetId, grid, row = 1, col = 0) => ({ updateCells: { rows: rowsOf(grid), fields: 'userEnteredValue', start: { sheetId, rowIndex: row - 1, columnIndex: col } } })
const colWidth = (sheetId, col, px) => ({ updateDimensionProperties: { range: { sheetId, dimension: 'COLUMNS', startIndex: col, endIndex: col + 1 }, properties: { pixelSize: px }, fields: 'pixelSize' } })
const rowHeight = (sheetId, row, px) => ({ updateDimensionProperties: { range: { sheetId, dimension: 'ROWS', startIndex: row - 1, endIndex: row }, properties: { pixelSize: px }, fields: 'pixelSize' } })
const fmt = (rg, f, fields) => ({ repeatCell: { range: rg, cell: { userEnteredFormat: f }, fields: 'userEnteredFormat(' + fields + ')' } })
const INK = { red: 0.12, green: 0.16, blue: 0.22 }, ROSE = { red: 0.76, green: 0.15, blue: 0.36 }, GREY = { red: 0.42, green: 0.45, blue: 0.5 }
const WHITE = { red: 1, green: 1, blue: 1 }, SOFT = { red: 0.99, green: 0.94, blue: 0.96 }, LINE = { red: 0.9, green: 0.9, blue: 0.92 }
const HEX = h => ({ red: parseInt(h.slice(1, 3), 16) / 255, green: parseInt(h.slice(3, 5), 16) / 255, blue: parseInt(h.slice(5, 7), 16) / 255 })

// Existing sheets are kept as is; add the new ones first.
const meta = await api('GET', '?fields=sheets.properties(sheetId,title)')
const have = new Set(meta.sheets.map(s => s.properties.sheetId))
const adds = [[DASH, 'Дашборд'], [JOUR, 'Журнал'], [REF, 'Довідник']].filter(([id]) => !have.has(id))
  .map(([sheetId, title]) => ({ addSheet: { properties: { sheetId, title } } }))
if (adds.length) await api('POST', ':batchUpdate', { requests: adds })

// --- Довідник: labels shown to the client (system codes on the left stay in English).
const months = ['Січень', 'Лютий', 'Березень', 'Квітень', 'Травень', 'Червень', 'Липень', 'Серпень', 'Вересень', 'Жовтень', 'Листопад', 'Грудень']
const statuses = [['held', 'Утримується (очікує передоплату)'], ['pending', 'Очікує підтвердження'], ['confirmed', 'Підтверджено'], ['completed', 'Виконано'],
  ['no_show', "Не з'явився"], ['cancelled_by_client', 'Скасовано клієнтом'], ['cancelled_by_staff', 'Скасовано майстром'], ['expired', 'Не підтверджено вчасно']]
const channels = [['miniapp', 'Telegram-застосунок'], ['instagram', 'Instagram'], ['phone', 'Дзвінок'], ['walk_in', 'Прийшли особисто'], ['other', 'Інше']]
const prepay = [['none', 'Не потрібна'], ['pending', 'Очікується'], ['claimed', 'Клієнт повідомив про оплату'], ['confirmed', 'Підтверджена'], ['failed', 'Не надійшла']]
const services = ['Манікюр', 'Покриття гель-лаком', 'Корекція брів', 'Педикюр', 'Фарбування брів', 'Ламінування вій']
const refGrid = Array.from({ length: 13 }, (_, i) => [
  i === 0 ? 'Код статусу' : statuses[i - 1]?.[0] ?? null, i === 0 ? 'Статус' : statuses[i - 1]?.[1] ?? null, null,
  i === 0 ? 'Код каналу' : channels[i - 1]?.[0] ?? null, i === 0 ? 'Канал' : channels[i - 1]?.[1] ?? null, null,
  i === 0 ? 'Код передоплати' : prepay[i - 1]?.[0] ?? null, i === 0 ? 'Передоплата' : prepay[i - 1]?.[1] ?? null, null,
  i === 0 ? 'Послуги салону' : services[i - 1] ?? null,
  null /* K spacer */, i === 0 ? 'Місяць' : months[i - 1]])
// Column indexes: A,B status; D,E channel; G,H prepay; J services; L months (col 11 -> L)
const refRows = refGrid.map(r => [r[0], r[1], r[2], r[3], r[4], r[5], r[6], r[7], r[8], r[9], r[10], r[11]])
// months must sit in column L (index 11); services in J (index 9)

// --- Журнал: one formula that builds a sorted, translated view of the technical «Записи» sheet.
const ZAP = "'Записи'!"
const journalFormula = '=QUERY({' + [
  ZAP + 'C2:C', ZAP + 'D2:D', ZAP + 'G2:G', ZAP + 'H2:H', ZAP + 'I2:I', ZAP + 'J2:J',
  `ARRAYFORMULA(IFERROR(VLOOKUP(${ZAP}N2:N,${R}$A$2:$B$9,2,FALSE),${ZAP}N2:N))`,
  ZAP + 'O2:O',
  `ARRAYFORMULA(IFERROR(VLOOKUP(${ZAP}S2:S,${R}$D$2:$E$6,2,FALSE),${ZAP}S2:S))`,
  `ARRAYFORMULA(IFERROR(VLOOKUP(${ZAP}L2:L,${R}$G$2:$H$6,2,FALSE),${ZAP}L2:L))`
].join(',') + '},"select * where Col1 is not null order by Col1 desc, Col2 desc",0)'
const journalHeader = ['Дата', 'Час', 'Майстер', 'Послуги', 'Хвилини', 'Ціна, грн', 'Статус', 'Клієнт', 'Канал', 'Передоплата']

// --- Дашборд
const D = {} // grid cells, key "row,col" (1-based row, 0-based col)
const put = (r, c, v) => { D[r + ',' + c] = v }
const g = col => String.fromCharCode(65 + col)
put(1, 0, 'Beauty Studio: облік записів')
put(2, 0, 'Усі показники рахуються формулами з аркуша «Журнал». Дані демонстраційні, імена та номери вигадані.')
const tiles = [
  ['Записів усього', `=COUNTA(${J}$A$2:$A)`], ['Виконано', `=COUNTIF(${J}$G$2:$G,${R}$B$5)`], ["Не з'явились", `=COUNTIF(${J}$G$2:$G,${R}$B$6)`],
  ['Скасовано', `=COUNTIF(${J}$G$2:$G,${R}$B$7)+COUNTIF(${J}$G$2:$G,${R}$B$8)`],
  ['Заплановано та в очікуванні', `=COUNTIF(${J}$G$2:$G,${R}$B$2)+COUNTIF(${J}$G$2:$G,${R}$B$3)+COUNTIF(${J}$G$2:$G,${R}$B$4)`],
  ['Не підтверджено вчасно', `=COUNTIF(${J}$G$2:$G,${R}$B$9)`], ['Частка неявок', '=IF(B5+C5=0,0,C5/(B5+C5))'],
  ['Дохід, грн', `=SUMIFS(${J}$F$2:$F,${J}$G$2:$G,${R}$B$5)`], ['Середній чек, грн', '=IF(B5=0,0,H5/B5)'], ['Клієнтів', `=COUNTUNIQUE(${J}$H$2:$H)`]]
tiles.forEach(([label, f], c) => { put(4, c, label); put(5, c, f) })
put(6, 0, '=IF(A5=B5+C5+D5+E5+F5,"Усі записи враховано: виконані, неявки, скасовані, заплановані та непідтверджені.","Є розбіжність у підрахунку, перевірте аркуш «Журнал».")')
const section = (start, title, headers) => { put(start, 0, title); headers.forEach((h, c) => put(start + 1, c, h)) }
const J_A = `${J}$A$2:$A`, J_G = `${J}$G$2:$G`, J_F = `${J}$F$2:$F`, J_C = `${J}$C$2:$C`, DONE = `${R}$B$5`, NOSHOW = `${R}$B$6`

// Weeks (rows 10..18)
section(8, 'Динаміка по тижнях', ['Тиждень', 'Усього записів', 'Виконано', 'Дохід, грн', 'Початок тижня'])
for (let i = 0; i < 9; i++) {
  const r = 10 + i
  put(r, 4, i === 0 ? `=MIN(${J_A})-WEEKDAY(MIN(${J_A}),3)` : `=E${r - 1}+7`)
  put(r, 0, `=TEXT($E${r},"dd.mm")&"–"&TEXT($E${r}+6,"dd.mm")`)
  put(r, 1, `=COUNTIFS(${J_A},">="&$E${r},${J_A},"<"&$E${r}+7)`)
  put(r, 2, `=COUNTIFS(${J_A},">="&$E${r},${J_A},"<"&$E${r}+7,${J_G},${DONE})`)
  put(r, 3, `=SUMIFS(${J_F},${J_A},">="&$E${r},${J_A},"<"&$E${r}+7,${J_G},${DONE})`)
}
// Months (rows 24..27)
section(22, 'Динаміка по місяцях', ['Місяць', 'Усього записів', 'Виконано', "Не з'явились", 'Дохід, грн', 'Частка неявок', 'Початок місяця'])
for (let i = 0; i < 4; i++) {
  const r = 24 + i
  put(r, 6, i === 0 ? `=EOMONTH(MIN(${J_A}),-1)+1` : `=IF(G${r - 1}="","",IF(EDATE(G${r - 1},1)>MAX(${J_A}),"",EDATE(G${r - 1},1)))`)
  const inMonth = `${J_A},">="&$G${r},${J_A},"<"&EDATE($G${r},1)`
  put(r, 0, `=IF($G${r}="","",INDEX(${R}$L$2:$L$13,MONTH($G${r}))&" "&YEAR($G${r}))`)
  put(r, 1, `=IF($G${r}="","",COUNTIFS(${inMonth}))`)
  put(r, 2, `=IF($G${r}="","",COUNTIFS(${inMonth},${J_G},${DONE}))`)
  put(r, 3, `=IF($G${r}="","",COUNTIFS(${inMonth},${J_G},${NOSHOW}))`)
  put(r, 4, `=IF($G${r}="","",SUMIFS(${J_F},${inMonth},${J_G},${DONE}))`)
  put(r, 5, `=IF($G${r}="","",IF(C${r}+D${r}=0,0,D${r}/(C${r}+D${r})))`)
}
// Masters (rows 38..39)
section(36, 'По майстрах', ['Майстер', 'Усього записів', 'Виконано', "Не з'явились", 'Дохід, грн', 'Частка неявок'])
for (let i = 0; i < 2; i++) {
  const r = 38 + i
  put(r, 0, `=IFERROR(INDEX(SORT(UNIQUE(${J_C})),${i + 1}),"")`)
  put(r, 1, `=COUNTIF(${J_C},$A${r})`)
  put(r, 2, `=COUNTIFS(${J_C},$A${r},${J_G},${DONE})`)
  put(r, 3, `=COUNTIFS(${J_C},$A${r},${J_G},${NOSHOW})`)
  put(r, 4, `=SUMIFS(${J_F},${J_C},$A${r},${J_G},${DONE})`)
  put(r, 5, `=IF(C${r}+D${r}=0,0,D${r}/(C${r}+D${r}))`)
}
// Statuses (rows 52..59)
section(50, 'Структура статусів', ['Статус', 'Записів', 'Частка від усіх'])
statuses.forEach((_, i) => { const r = 52 + i; put(r, 0, `=${R}B${2 + i}`); put(r, 1, `=COUNTIF(${J_G},$A${r})`); put(r, 2, `=IF($A$5=0,0,B${r}/$A$5)`) })
// Channels (rows 66..70)
section(64, 'Канали записів', ['Канал', 'Записів', 'Частка від усіх'])
channels.forEach((_, i) => { const r = 66 + i; put(r, 0, `=${R}E${2 + i}`); put(r, 1, `=COUNTIF(${J}$I$2:$I,$A${r})`); put(r, 2, `=IF($A$5=0,0,B${r}/$A$5)`) })
// Services (rows 80..85)
section(78, 'Послуги', ['Послуга', 'Записів із цією послугою', 'З них виконано'])
services.forEach((_, i) => { const r = 80 + i; put(r, 0, `=${R}J${2 + i}`); put(r, 1, `=COUNTIF(${J}$D$2:$D,"*"&$A${r}&"*")`)
  put(r, 2, `=COUNTIFS(${J}$D$2:$D,"*"&$A${r}&"*",${J_G},${DONE})`) })
put(86, 0, 'Один візит може містити кілька послуг, тому сума по послугах більша за кількість записів.')

const dashRows = []
for (let r = 1; r <= 86; r++) dashRows.push(Array.from({ length: 10 }, (_, c) => D[r + ',' + c] ?? null))

const req = []
req.push(write(REF, refRows), write(JOUR, [journalHeader]), write(JOUR, [[journalFormula]], 2), write(DASH, dashRows))

// ---- formatting (one style for all three new sheets)
for (const id of [DASH, JOUR, REF]) req.push(fmt({ sheetId: id }, { textFormat: { fontFamily: 'Arial', fontSize: 10, foregroundColor: INK }, verticalAlignment: 'MIDDLE' }, 'textFormat,verticalAlignment'))
const headerStyle = { backgroundColor: INK, textFormat: { fontFamily: 'Arial', fontSize: 10, bold: true, foregroundColor: WHITE }, wrapStrategy: 'WRAP', verticalAlignment: 'MIDDLE' }
const headerFields = 'backgroundColor,textFormat,wrapStrategy,verticalAlignment'
// Журнал
req.push(fmt(range(JOUR, 1, 0, 1, 9), headerStyle, headerFields), rowHeight(JOUR, 1, 32))
req.push(fmt(range(JOUR, 2, 0, 1000, 0), { numberFormat: { type: 'DATE', pattern: 'dd.mm.yyyy' }, horizontalAlignment: 'LEFT' }, 'numberFormat,horizontalAlignment'))
req.push(fmt(range(JOUR, 2, 1, 1000, 1), { numberFormat: { type: 'TIME', pattern: 'hh:mm' }, horizontalAlignment: 'LEFT' }, 'numberFormat,horizontalAlignment'))
req.push(fmt(range(JOUR, 2, 4, 1000, 4), { numberFormat: { type: 'NUMBER', pattern: '0' } }, 'numberFormat'))
req.push(fmt(range(JOUR, 2, 5, 1000, 5), { numberFormat: { type: 'NUMBER', pattern: '#,##0' } }, 'numberFormat'))
;[96, 62, 130, 280, 92, 90, 270, 150, 160, 190].forEach((w, c) => req.push(colWidth(JOUR, c, w)))
req.push({ updateSheetProperties: { properties: { sheetId: JOUR, gridProperties: { frozenRowCount: 1 }, tabColorStyle: { rgbColor: ROSE } }, fields: 'gridProperties.frozenRowCount,tabColorStyle' } })
req.push({ setBasicFilter: { filter: { range: range(JOUR, 1, 0, 1000, 9) } } })
const statusRule = (text, bg, fg, index) => ({ addConditionalFormatRule: { index, rule: { ranges: [range(JOUR, 2, 6, 1000, 6)],
  booleanRule: { condition: { type: 'TEXT_EQ', values: [{ userEnteredValue: text }] }, format: { backgroundColor: HEX(bg), textFormat: { foregroundColor: HEX(fg), bold: true } } } } } })
;[['Виконано', '#E6F4EA', '#137333'], ['Підтверджено', '#E8F0FE', '#1A56DB'], ['Очікує підтвердження', '#FEF3C7', '#92400E'],
  ['Утримується (очікує передоплату)', '#FEF3C7', '#92400E'], ["Не з'явився", '#FDE2E1', '#B3261E'], ['Скасовано клієнтом', '#EEEEEE', '#5F6368'],
  ['Скасовано майстром', '#EEEEEE', '#5F6368'], ['Не підтверджено вчасно', '#EEEEEE', '#5F6368']].forEach(([t, bg, fg], i) => req.push(statusRule(t, bg, fg, i)))
// Довідник
req.push(fmt(range(REF, 1, 0, 1, 11), headerStyle, headerFields))
;[110, 250, 20, 110, 190, 20, 130, 220, 20, 190, 20, 110].forEach((w, c) => req.push(colWidth(REF, c, w)))
req.push({ updateSheetProperties: { properties: { sheetId: REF, gridProperties: { frozenRowCount: 1 }, tabColorStyle: { rgbColor: GREY } }, fields: 'gridProperties.frozenRowCount,tabColorStyle' } })
// Дашборд
req.push({ updateSheetProperties: { properties: { sheetId: DASH, gridProperties: { hideGridlines: true }, tabColorStyle: { rgbColor: ROSE } }, fields: 'gridProperties.hideGridlines,tabColorStyle' } })
req.push(colWidth(DASH, 0, 230)); for (let c = 1; c <= 9; c++) req.push(colWidth(DASH, c, 112))
req.push(fmt(range(DASH, 1, 0, 1, 0), { textFormat: { fontFamily: 'Arial', fontSize: 20, bold: true, foregroundColor: INK } }, 'textFormat'), rowHeight(DASH, 1, 40))
req.push(fmt(range(DASH, 2, 0, 2, 0), { textFormat: { fontFamily: 'Arial', fontSize: 10, foregroundColor: GREY } }, 'textFormat'))
req.push(fmt(range(DASH, 4, 0, 4, 9), { backgroundColor: SOFT, textFormat: { fontFamily: 'Arial', fontSize: 9, foregroundColor: GREY, bold: true }, wrapStrategy: 'WRAP', verticalAlignment: 'MIDDLE', horizontalAlignment: 'CENTER' }, 'backgroundColor,textFormat,wrapStrategy,verticalAlignment,horizontalAlignment'), rowHeight(DASH, 4, 42))
req.push(fmt(range(DASH, 5, 0, 5, 9), { backgroundColor: SOFT, textFormat: { fontFamily: 'Arial', fontSize: 18, bold: true, foregroundColor: ROSE }, horizontalAlignment: 'CENTER', verticalAlignment: 'MIDDLE', numberFormat: { type: 'NUMBER', pattern: '#,##0' } }, 'backgroundColor,textFormat,horizontalAlignment,verticalAlignment,numberFormat'), rowHeight(DASH, 5, 44))
req.push(fmt(range(DASH, 5, 6, 5, 6), { numberFormat: { type: 'PERCENT', pattern: '0.0%' } }, 'numberFormat'))
req.push(fmt(range(DASH, 6, 0, 6, 0), { textFormat: { fontFamily: 'Arial', fontSize: 9, italic: true, foregroundColor: GREY } }, 'textFormat'))
const sections = [[8, 4, 9, ['Тиждень', 'Усього записів', 'Виконано', 'Дохід, грн', 'Початок тижня']], [22, 6, 4, []], [36, 5, 2, []], [50, 2, 8, []], [64, 2, 5, []], [78, 2, 6, []]]
for (const [start, lastCol, n] of sections) {
  req.push(fmt(range(DASH, start, 0, start, 0), { textFormat: { fontFamily: 'Arial', fontSize: 13, bold: true, foregroundColor: INK } }, 'textFormat'), rowHeight(DASH, start, 30))
  req.push(fmt(range(DASH, start + 1, 0, start + 1, lastCol), headerStyle, headerFields), rowHeight(DASH, start + 1, 34))
  req.push(fmt(range(DASH, start + 2, 0, start + 1 + n, lastCol), { borders: { bottom: { style: 'SOLID', color: LINE } }, numberFormat: { type: 'NUMBER', pattern: '#,##0' } }, 'borders,numberFormat'))
}
// percent, date helper columns
req.push(fmt(range(DASH, 24, 5, 27, 5), { numberFormat: { type: 'PERCENT', pattern: '0.0%' } }, 'numberFormat'))
req.push(fmt(range(DASH, 38, 5, 39, 5), { numberFormat: { type: 'PERCENT', pattern: '0.0%' } }, 'numberFormat'))
req.push(fmt(range(DASH, 52, 2, 59, 2), { numberFormat: { type: 'PERCENT', pattern: '0.0%' } }, 'numberFormat'))
req.push(fmt(range(DASH, 66, 2, 70, 2), { numberFormat: { type: 'PERCENT', pattern: '0.0%' } }, 'numberFormat'))
req.push(fmt(range(DASH, 10, 4, 18, 4), { numberFormat: { type: 'DATE', pattern: 'dd.mm.yyyy' }, textFormat: { fontFamily: 'Arial', fontSize: 9, foregroundColor: GREY } }, 'numberFormat,textFormat'))
req.push(fmt(range(DASH, 24, 6, 27, 6), { numberFormat: { type: 'DATE', pattern: 'dd.mm.yyyy' }, textFormat: { fontFamily: 'Arial', fontSize: 9, foregroundColor: GREY } }, 'numberFormat,textFormat'))
req.push(fmt(range(DASH, 86, 0, 86, 0), { textFormat: { fontFamily: 'Arial', fontSize: 9, italic: true, foregroundColor: GREY } }, 'textFormat'))
req.push(fmt(range(DASH, 5, 0, 5, 9), { }, ''))

// ---- charts (right of the tables, column I)
const src = (r1, c1, r2, c2) => ({ sourceRange: { sources: [range(DASH, r1, c1, r2, c2)] } })
const chart = (row, title, spec, w = 560, h = 290) => ({ addChart: { chart: { spec: { title, titleTextFormat: { fontFamily: 'Arial', fontSize: 12, bold: true }, fontName: 'Arial', ...spec },
  position: { overlayPosition: { anchorCell: { sheetId: DASH, rowIndex: row - 1, columnIndex: 8 }, offsetXPixels: 20, offsetYPixels: 4, widthPixels: w, heightPixels: h } } } } })
const series = (r1, c, r2, color) => ({ series: src(r1, c, r2, c), targetAxis: 'LEFT_AXIS', color: HEX(color), colorStyle: { rgbColor: HEX(color) } })
req.push(chart(8, 'Записи по тижнях', { basicChart: { chartType: 'LINE', legendPosition: 'BOTTOM_LEGEND', headerCount: 1,
  axis: [{ position: 'BOTTOM_AXIS' }, { position: 'LEFT_AXIS' }], domains: [{ domain: src(9, 0, 18, 0) }],
  series: [series(9, 1, 18, '#C2255C'), series(9, 2, 18, '#868E96')] } }))
req.push(chart(22, 'Дохід по місяцях, грн', { basicChart: { chartType: 'COLUMN', legendPosition: 'NO_LEGEND', headerCount: 1,
  axis: [{ position: 'BOTTOM_AXIS' }, { position: 'LEFT_AXIS' }], domains: [{ domain: src(23, 0, 26, 0) }], series: [series(23, 4, 26, '#C2255C')] } }))
req.push(chart(36, 'Майстри: записи та виконані візити', { basicChart: { chartType: 'COLUMN', legendPosition: 'BOTTOM_LEGEND', headerCount: 1,
  axis: [{ position: 'BOTTOM_AXIS' }, { position: 'LEFT_AXIS' }], domains: [{ domain: src(37, 0, 39, 0) }],
  series: [series(37, 1, 39, '#868E96'), series(37, 2, 39, '#C2255C'), series(37, 3, 39, '#F59F00')] } }))
req.push(chart(50, 'Структура статусів', { pieChart: { legendPosition: 'RIGHT_LEGEND', domain: src(52, 0, 59, 0), series: src(52, 1, 59, 1), pieHole: 0.5 } }, 560, 300))
req.push(chart(64, 'Канали записів', { basicChart: { chartType: 'BAR', legendPosition: 'NO_LEGEND', headerCount: 1,
  axis: [{ position: 'BOTTOM_AXIS' }, { position: 'LEFT_AXIS' }], domains: [{ domain: src(65, 0, 70, 0) }], series: [series(65, 1, 70, '#C2255C')] } }))
req.push(chart(78, 'Послуги: кількість записів', { basicChart: { chartType: 'BAR', legendPosition: 'BOTTOM_LEGEND', headerCount: 1,
  axis: [{ position: 'BOTTOM_AXIS' }, { position: 'LEFT_AXIS' }], domains: [{ domain: src(79, 0, 85, 0) }],
  series: [series(79, 1, 85, '#868E96'), series(79, 2, 85, '#C2255C')] } }))

const clean = req.filter(r => !(r.repeatCell && r.repeatCell.fields === 'userEnteredFormat()'))
// Charts are added only once: remove previous ones on this sheet first.
const existing = await api('GET', '?fields=sheets(properties(sheetId),charts(chartId))')
const old = existing.sheets.find(s => s.properties.sheetId === DASH)?.charts ?? []
const del = old.map(c => ({ deleteEmbeddedObject: { objectId: c.chartId } }))
await api('POST', ':batchUpdate', { requests: [...del, ...clean] })
console.log('applied', clean.length, 'requests;', old.length, 'old charts removed')
