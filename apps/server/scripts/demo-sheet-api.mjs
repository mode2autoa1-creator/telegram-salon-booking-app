// Thin Sheets REST helper for demo scripts: reuses the project's service-account auth (the key is read by project code, never printed).
import { ledgerConfig } from '../src/ledger-config.ts'
import { loadEnvironment } from '../src/config.ts'
import { GoogleSheetsSink, readGoogleCredentials } from '../src/ledger-google.ts'

loadEnvironment()
const config = ledgerConfig(process.env)
if (config.sink !== 'google') throw new Error('LEDGER_SINK must be google (use pnpm demo ...)')
if (process.env.ALLOW_DEMO_SEED !== '1') throw new Error('Demo sheet scripts require ALLOW_DEMO_SEED=1 (use pnpm demo ...)')
const sink = new GoogleSheetsSink(config.id, await readGoogleCredentials(config.keyFile))
export async function api(method, path, body) {
  const token = await sink.accessToken()
  const res = await fetch('https://sheets.googleapis.com/v4/spreadsheets/' + config.id + path, {
    method, headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined
  })
  const text = await res.text()
  if (!res.ok) throw new Error(`${method} ${path} -> ${res.status}`)
  return text ? JSON.parse(text) : {}
}
