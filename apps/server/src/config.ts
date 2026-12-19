import { fileURLToPath } from 'node:url'
import { existsSync } from 'node:fs'
export const root = fileURLToPath(new URL('../../../', import.meta.url))
export function loadEnvironment() {
  const path = new URL('../../../.env', import.meta.url)
  if (existsSync(path)) process.loadEnvFile(fileURLToPath(path))
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required')
  return process.env.DATABASE_URL
}
