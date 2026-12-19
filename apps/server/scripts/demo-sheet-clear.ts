// Clears the data rows of the demo accounting sheet (headers, formulas and presentation sheets stay).
// Demo only: needs ALLOW_DEMO_SEED=1 and a database whose name ends in _demo.
import { loadEnvironment } from '../src/config'
import { ledgerConfig } from '../src/ledger-config'
import { GoogleSheetsSink, readGoogleCredentials } from '../src/ledger-google'

const url = new URL(loadEnvironment())
if (process.env.ALLOW_DEMO_SEED !== '1' || !/^\/[a-z0-9_]+_demo$/.test(url.pathname)) {
  console.error('Demo sheet clearing requires ALLOW_DEMO_SEED=1 and a DATABASE_URL database ending in _demo')
  process.exit(1)
}
const config = ledgerConfig(process.env)
if (config.sink !== 'google') { console.log('LEDGER_SINK is not google: nothing to clear'); process.exit(0) }
const sink = new GoogleSheetsSink(config.id, await readGoogleCredentials(config.keyFile)) as unknown as { accessToken(): Promise<string> }
const response = await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${config.id}/values:batchClear`, {
  method: 'POST',
  headers: { authorization: 'Bearer ' + await sink.accessToken(), 'content-type': 'application/json' },
  body: JSON.stringify({ ranges: ["'Записи'!A2:W5000", "'Клиенты'!A2:G5000"] })
})
if (!response.ok) { console.error('Clearing failed with status ' + response.status); process.exit(1) }
console.log('Demo sheet data rows cleared')
