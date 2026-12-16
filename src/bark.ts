/** Opt-in, status-only Bark delivery for the local Desktop Host. */
import { constants } from 'node:fs'
import { open } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

interface Session {
  id: string
  header: { cwd?: string; origin?: string; delegationDepth?: number }
}

type SessionEvent =
  | { type: 'turn/end'; data: { reason: { kind: string } } }
  | { type: 'approval/asked'; data: { id: string } }
  | { type: 'approval/decided'; data: { id: string } }

export interface BarkContext {
  effect(setup: () => () => Promise<void>, label: string): void
  on(name: 'session/event', listener: (session: Session, event: SessionEvent) => void): void
  on(name: 'agent/error', listener: (event: { agent: { session: Session } }) => void): void
  on(name: 'agent/status', listener: (event: { agent: { session: Session }; status: string }) => void): void
  typertGateway: {
    getPendingRemoteEvents(): readonly { event: string; agentId?: string }[]
  }
}

interface BarkIO {
  open: typeof open
  fetch: typeof fetch
  delay: typeof delay
  warn(message: string): void
}

type Message = '等待授权' | '任务完成' | '任务失败'
interface Approval {
  agentId: string
  ids: Set<string>
  sent: boolean
}

function rootSession({ header }: Session) {
  return header.cwd !== undefined && (header.origin === undefined || header.origin === 'rewind')
    && (header.delegationDepth ?? 0) === 0
}

async function deviceKey(io: BarkIO): Promise<string | undefined> {
  const path = join(homedir(), '.config', 'dsh-remote', 'bark.key')
  let file
  try {
    file = await io.open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
    throw error
  }
  try {
    const stat = await file.stat()
    if (stat.isFile() && stat.uid === process.getuid!() && (stat.mode & 0o7777) === 0o600 && stat.size <= 258) {
      const buffer = Buffer.alloc(259)
      const { bytesRead } = await file.read(buffer)
      const match = /^([A-Za-z0-9_-]{1,256})(?:\r?\n)?$/.exec(buffer.toString('utf8', 0, bytesRead))
      if (bytesRead === stat.size && match) return match[1]
    }
    io.warn('Bark 未发送：请检查设备密钥是否为本人所有的 0600 单行文件。')
  } finally {
    await file.close()
  }
}

/**
 * Register once on the Host. Removing the key disables subsequent deliveries, not in-flight requests.
 * @param ctx Cordis plugin context with typertGateway injected.
 * @param io Local I/O adapters for isolated tests.
 */
export function installBark(ctx: BarkContext, io: BarkIO = { open, fetch, delay, warn: console.warn }): void {
  const owner = new AbortController()
  const jobs = new Set<Promise<void>>()
  const outcomes = new WeakMap<Session, string>()
  const approvals = new WeakMap<Session, Approval>()

  async function deliver(body: Message, approval?: Approval) {
    if (approval) await io.delay(1000, undefined, { signal: owner.signal, ref: false })
    if (owner.signal.aborted || approval?.ids.size === 0) return
    const key = await deviceKey(io)
    if (!key || owner.signal.aborted) return
    if (approval) {
      // Policy 'never' also records approval/asked. Only the gateway knows which prompts are pending.
      if (approval.sent || !approval.ids.size || !ctx.typertGateway.getPendingRemoteEvents().some(
        row => row.event === 'approval/request' && row.agentId === approval.agentId,
      )) return
      approval.sent = true
    }
    const response = await io.fetch('https://api.day.app/push', {
      method: 'POST', redirect: 'error', headers: { 'Content-Type': 'application/json' },
      signal: AbortSignal.any([owner.signal, AbortSignal.timeout(5000)]),
      body: JSON.stringify({ device_key: key, title: 'DSH', body }),
    })
    const result = await response.json() as { code?: unknown } | null
    if (!response.ok || result?.code !== 200) io.warn('Bark 未确认送达，请检查设备密钥和服务状态。')
  }

  function send(body: Message, approval?: Approval) {
    if (owner.signal.aborted) return
    const job: Promise<void> = deliver(body, approval).catch(() => {
      if (!owner.signal.aborted) io.warn('Bark 送达状态未知，未重试。请检查密钥文件和网络。')
    }).finally(() => jobs.delete(job))
    jobs.add(job)
  }

  ctx.effect(() => async () => {
    owner.abort()
    await Promise.allSettled(jobs)
  }, 'desktop-remote.bark')

  ctx.on('session/event', (session, { type, data }) => {
    if (type !== 'turn/end' && type !== 'approval/asked' && type !== 'approval/decided') return
    if (!rootSession(session)) return
    const pending = approvals.get(session)
    if (type === 'approval/asked') {
      const group = pending ?? { agentId: session.id, ids: new Set<string>(), sent: false }
      if (group.ids.has(data.id)) return
      group.ids.add(data.id)
      approvals.set(session, group)
      if (!group.sent) send('等待授权', group)
      return
    }
    if (type === 'approval/decided') {
      pending?.ids.delete(data.id)
      if (!pending?.ids.size) approvals.delete(session)
      return
    }
    pending?.ids.clear()
    approvals.delete(session)
    outcomes.set(session, data.reason.kind)
  })
  ctx.on('agent/error', ({ agent }) => {
    if (rootSession(agent.session)) outcomes.set(agent.session, 'error')
  })
  // One driver interval can close several turns. A failed append may only emit agent/error.
  ctx.on('agent/status', ({ agent: { session }, status }) => {
    const outcome = outcomes.get(session)
    outcomes.delete(session)
    if (status !== 'idle') return
    if (outcome === 'completed') send('任务完成')
    if (outcome === 'error') send('任务失败')
  })
}
