import { readdirSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import type uk from './uk'

const dictionaries = new Map<string, typeof uk>()
const directories = [new URL('.', import.meta.url)]
if (process.env.BOT_LOCALES_DIR) {
  directories.push(pathToFileURL(resolve(process.env.BOT_LOCALES_DIR) + '/'))
}

for (const directory of directories) {
  for (const file of readdirSync(directory).sort()) {
    const code = file.match(/^([a-z]{2})\.(?:ts|js|mjs)$/)?.[1]
    if (code) dictionaries.set(code, (await import(new URL(file, directory).href)).default)
  }
}

export const botLanguages = [...dictionaries]
export function botLanguage(code?: string) {
  const base = code?.toLowerCase().split(/[-_]/)[0]
  return base && dictionaries.has(base) ? base : 'uk'
}

export function botText(code: string) {
  return dictionaries.get(botLanguage(code))!
}
