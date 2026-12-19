import { defineConfig, loadEnv } from 'vite'
import react from '@vitejs/plugin-react'
import { fileURLToPath } from 'node:url'
const root = fileURLToPath(new URL('../../', import.meta.url))
export default defineConfig(({ mode }) => {
  const envDir = mode === 'offline' ? false : root
  const env = envDir ? loadEnv(mode, envDir, ['SERVER_HOST', 'SERVER_PORT', 'MINIAPP_DEV_ORIGIN']) : {}
  const origin = new URL(env.MINIAPP_DEV_ORIGIN ?? 'http://localhost:5173')
  return {
    plugins: [react()], envDir, server: {
      host: origin.hostname, port: Number(origin.port || 5173), strictPort: true,
      // Dev tunnels used to open the app inside Telegram (a named tunnel/domain goes here or into PUBLIC_BASE_URL host).
      allowedHosts: ['localhost', '.trycloudflare.com', '.ngrok-free.app', '.ngrok.app', '.ngrok.dev'],
      fs: { allow: [root] }, proxy: { '/api': 'http://' + (env.SERVER_HOST ?? '127.0.0.1') + ':' + (env.SERVER_PORT ?? 3000) }
    }
  }
})
