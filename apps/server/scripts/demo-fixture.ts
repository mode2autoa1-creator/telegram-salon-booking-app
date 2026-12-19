import { readFile } from 'node:fs/promises'
import type pg from 'pg'

/** Base demo fixture; `history` adds eight weeks of past visits for the showcase database (tests use the base set). */
export async function populateDemo(client: Pick<pg.Client, 'query'>, options: { history?: boolean } = {}) {
  const files = ['seed.sql', 'demo-berlin.sql', 'demo.sql', ...(options.history ? ['demo-history.sql'] : [])]
  for (const file of files) await client.query(await readFile(new URL('../src/' + file, import.meta.url), 'utf8'))
}
