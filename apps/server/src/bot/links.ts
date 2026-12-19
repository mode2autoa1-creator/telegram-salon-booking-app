import { parseStartParam, type LaunchKind } from '@app/shared'
import { ApiError } from '../access'

export function miniAppLink(env: NodeJS.ProcessEnv, kind: LaunchKind, id: string) {
  const param = kind + '_' + id
  if (!parseStartParam(param)) throw new ApiError(400, 'invalid_start_param')
  const bot = env.TELEGRAM_BOT_USERNAME
  const app = env.TELEGRAM_MINIAPP_SHORT_NAME
  if (!bot || !app || !/^[A-Za-z0-9_]+$/.test(bot) || !/^[A-Za-z0-9_]+$/.test(app))
    throw new ApiError(503, 'miniapp_link_unavailable')
  const url = new URL('https://t.me/' + bot + '/' + app)
  url.searchParams.set('startapp', param)
  return url.href
}
