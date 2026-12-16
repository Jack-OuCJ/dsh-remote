import { installBark, type BarkContext } from './bark.js'
import { parseConfig } from './config.js'
import { privateHeaders, startGuard } from './serve.js'

export const inject = ['webServer', 'typertGateway']
type Host = BarkContext & {
  webServer: { getOrigin(): string }
  logger: { warn(message: string): void }
  on(event: 'webserver/request', handler: ReturnType<typeof privateHeaders>, options: { prepend: true }): void
}

/** Reuse the authenticated Desktop listener. A generic build never starts a tunnel. */
export function apply(ctx: Host, settings?: unknown) {
  if (!settings || !Object.keys(settings).length) {
    ctx.logger.warn('DSH Remote：未配置私网节点，转发和通知未启动。')
    return
  }
  const config = parseConfig(settings)
  ctx.on('webserver/request', privateHeaders(config.hostname), { prepend: true })
  ctx.effect(() => startGuard(ctx.webServer.getOrigin(), config, s => ctx.logger.warn(s)), 'desktop-remote: private HTTPS')
  installBark(ctx)
}
