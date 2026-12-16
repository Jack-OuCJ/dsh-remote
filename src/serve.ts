import { spawn, type ChildProcess } from 'node:child_process'
import type { IncomingMessage, OutgoingHttpHeader, ServerResponse } from 'node:http'
import { fileURLToPath } from 'node:url'
import type { RemoteConfig } from './config.js'

export function target(origin: string): string {
  const url = new URL(origin)
  if (url.origin !== origin.replace(/\/$/, '') || url.protocol !== 'http:' ||
      url.hostname !== '127.0.0.1' || !url.port) {
    throw new Error('Not a local Desktop origin')
  }
  return url.origin
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function identity(status: unknown, { hostname, nodeID }: RemoteConfig): boolean {
  return record(status) && status.BackendState === 'Running' && record(status.Self) &&
    status.Self.Online === true && status.Self.ID === nodeID && status.Self.DNSName === hostname + '.' &&
    Array.isArray(status.CertDomains) && status.CertDomains.includes(hostname)
}

function noFunnel(state: Record<string, unknown>): boolean {
  return state.AllowFunnel == null || (record(state.AllowFunnel) && !Object.values(state.AllowFunnel).some(Boolean))
}

function free(state: unknown): boolean {
  if (!record(state) || !noFunnel(state)) return false
  if (state.TCP != null && (!record(state.TCP) || state.TCP['443'])) return false
  if (state.Web != null && (!record(state.Web) || Object.keys(state.Web).some(key => key.endsWith(':443')))) return false
  return state.Foreground == null || (record(state.Foreground) && Object.values(state.Foreground).every(free))
}

export function ready(status: unknown, state: unknown, config: RemoteConfig): boolean {
  return identity(status, config) && free(state)
}

function ownsProxy(session: unknown, host: string, origin: string): session is Record<string, unknown> {
  if (!record(session) || !record(session.Web) || !record(session.TCP)) return false
  const web = session.Web[host]
  const tcp = session.TCP['443']
  return record(web) && record(web.Handlers) && record(web.Handlers['/']) &&
    web.Handlers['/'].Proxy === origin && record(tcp) && tcp.HTTPS === true
}

export function healthy(status: unknown, state: unknown, origin: string, config: RemoteConfig): boolean {
  if (!identity(status, config) || !record(state) || !record(state.Foreground)) return false
  const { Foreground, ...rest } = state
  if (!free(rest)) return false
  let found = false
  for (const session of Object.values(Foreground)) {
    if (ownsProxy(session, config.hostname + ':443', origin)) {
      if (found || !noFunnel(session)) return false
      found = true
    } else if (!free(session)) return false
  }
  return found
}

export function secure(value: OutgoingHttpHeader): OutgoingHttpHeader
export function secure(value: unknown): unknown
export function secure(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(secure)
  return typeof value === 'string' && !/;\s*secure\s*(?:;|$)/i.test(value) ? value + '; Secure' : value
}

// Keep Desktop HTTP and its authentication untouched; secure only the private host.
export function privateHeaders(hostname: string) {
  return async (req: Pick<IncomingMessage, 'headers'>, res: ServerResponse, next: () => unknown) => {
    if (req.headers.host === hostname || req.headers.host === hostname + ':443') {
      res.setHeader('Strict-Transport-Security', 'max-age=2592000')
      const head = res.writeHead
      res.writeHead = function (this: ServerResponse, status: number, ...args: unknown[]) {
        const cookies = this.getHeader('set-cookie')
        if (cookies !== undefined) this.setHeader('set-cookie', secure(cookies))
        const index = typeof args[0] === 'string' ? 1 : 0
        const headers = args[index]
        if (Array.isArray(headers)) {
          args[index] = headers.map((value, i) =>
            i % 2 && String(headers[i - 1]).toLowerCase() === 'set-cookie' ? secure(value) : value)
        } else if (record(headers)) {
          args[index] = Object.fromEntries(Object.entries(headers).map(([key, value]) =>
            [key, key.toLowerCase() === 'set-cookie' ? secure(value) : value]))
        }
        return Reflect.apply(head, this, [status, ...args])
      }
    }
    await next()
  }
}

// Closing stdin also retires the helper if Desktop crashes without unloading the plugin.
export function startGuard(origin: string, config: RemoteConfig, warn: (message: string) => void, launch = spawn) {
  const { hostname, nodeID, cli } = config
  const args = [fileURLToPath(new URL('./guard.js', import.meta.url)), target(origin), JSON.stringify({ hostname, nodeID, cli })]
  let stopping = false
  let retry: NodeJS.Timeout | undefined
  let child: ChildProcess
  let closed: Promise<void>
  let backoff = 2000

  function start() {
    const began = Date.now()
    child = launch(process.execPath, args, {
      env: { HOME: process.env.HOME, PATH: '/usr/bin:/bin:/usr/sbin:/sbin', ELECTRON_RUN_AS_NODE: '1' },
      stdio: ['pipe', 'ignore', 'pipe'], windowsHide: true,
    })
    child.on('error', () => warn('无法启动私网转发助手'))
    child.stdin?.on('error', () => {})
    child.stderr?.on('data', (chunk: Buffer) => {
      if (!stopping && chunk.toString().includes('DSH_SERVE_WAIT')) {
        warn('私网入口暂不可用，请检查 Tailscale App、设备身份及 443 端口占用。')
      }
    })
    closed = new Promise<void>(resolve => child.once('close', () => {
      resolve()
      if (stopping) return
      if (Date.now() - began > 60000) backoff = 2000
      warn('私网转发助手意外退出，将自动重试')
      retry = setTimeout(start, backoff)
      backoff = Math.min(60000, backoff * 2)
    }))
  }
  start()
  return async () => {
    stopping = true
    clearTimeout(retry)
    child.stdin?.end()
    await closed
  }
}
