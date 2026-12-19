import { spawnSync } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { root } from '../src/config'

const criteria = [
  ['seed', 'Полнота демо-набора и переход на летнее время в Берлине'],
  ['2', 'Конкурентная запись, один успех и один 409'],
  ['3', 'Создание, перенос, отмена и смена статуса в локальном XLSX'],
  ['5', 'Окно отмены и переноса'],
  ['6', 'Удержание, заявление об оплате, решение мастера и истечение через API'],
  ['7', 'Ручная запись клиента без Telegram'],
  ['9', 'Запись при сбое Google Sheets и повторная синхронизация через фейковый API'],
  ['10', 'Число записей по статусам, выручка, доля неявок и повторные клиенты в API и XLSX'],
  ['11', 'Вход по заглушке запрещён без обоих dev-флагов'],
  ['i18n', 'Словарь pl, настройка в БД и сообщение через заглушку отправки']
]
type TestResult = { title: string; status: string }
type VitestReport = { testResults: { assertionResults: TestResult[] }[] }
const labels: Record<string, string> = { passed: 'Пройдено', failed: 'Ошибка', skipped: 'Пропущено', pending: 'Пропущено' }
const marker = /<!-- acceptance:begin -->[\s\S]*?<!-- acceptance:end -->/

const temp = await mkdtemp(join(tmpdir(), 'booking-accept-report-'))
try {
  const resultFile = join(temp, 'results.json')
  const command = spawnSync(process.execPath, [
    join(root, 'node_modules/vitest/vitest.mjs'), 'run', '--config', 'apps/server/vitest.config.ts',
    'apps/server/test/acceptance.test.ts', '--reporter=json', '--outputFile=' + resultFile
  ], { cwd: root, stdio: 'inherit' })
  let results: TestResult[] = []
  try {
    const raw = JSON.parse(await readFile(resultFile, 'utf8')) as VitestReport
    results = raw.testResults.flatMap(file => file.assertionResults)
  } catch {
    // The report still records an execution error if Vitest did not produce JSON.
  }
  const outcomes = new Map(results.map(test => [test.title.match(/^\[([^\]]+)\]/)?.[1], test.status]))
  const complete = command.status === 0 && criteria.every(([id]) => outcomes.get(id) === 'passed')
  const summary = complete ? 'Все проверки пройдены.' : 'Прогон неполный или обнаружены ошибки.'
  const rows = criteria.map(([id, title]) => '| ' + id + ' | ' + title + ' | ' + (labels[outcomes.get(id) ?? ''] ?? 'Нет результата') + ' |')
  const path = join(root, 'docs/ACCEPTANCE.md')
  const document = await readFile(path, 'utf8')
  if (!marker.test(document)) throw new Error('Acceptance report markers are missing')
  await writeFile(path, document.replace(marker, [
    '<!-- acceptance:begin -->', 'Прогон от ' + new Date().toISOString() + ' (UTC). ' + summary, '',
    '| Проверка | Сценарий | Итог |', '| --- | --- | --- |', ...rows, '',
    ...(!complete ? ['Если PostgreSQL недоступен, тесты с демо-данными помечаются как пропущенные. Для локальной диагностики запустите `pnpm exec vitest run --config apps/server/vitest.config.ts apps/server/test/acceptance.test.ts`.', ''] : []),
    '<!-- acceptance:end -->'
  ].join('\n')))
  console.log(summary + ' Отчёт в docs/ACCEPTANCE.md.')
  if (!complete) process.exitCode = 1
} finally {
  await rm(temp, { recursive: true, force: true })
}
