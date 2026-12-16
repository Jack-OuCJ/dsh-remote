import { execFile, spawn } from 'node:child_process'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import { parseConfig } from './config.js'
import { healthy, ready, target } from './serve.js'

// The GUI binary otherwise tries to open another window without a TTY.
process.env.TAILSCALE_BE_CLI = '1'
const run = promisify(execFile)
const upstream = target(process.argv[2] ?? '')
const config = parseConfig(JSON.parse(process.argv[3] ?? 'null'))
const lifetime = new AbortController()
const { signal } = lifetime
const stop = () => lifetime.abort()
process.stdin.once('end', stop).once('error', stop).resume()
process.once('SIGTERM', stop)
process.once('SIGINT', stop)

async function read(args: string[]): Promise<unknown> {
  const { stdout } = await run(config.cli, args, { signal, timeout: 6000, maxBuffer: 4194304 })
  return JSON.parse(stdout)
}

function serve(): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    signal.throwIfAborted()
    const child = spawn(config.cli, ['serve', '--https=443', upstream], { stdio: 'ignore' })
    let timer: NodeJS.Timeout | undefined
    let ended = false
    const stopOnExit = () => {
      if (!ended) child.kill('SIGINT')
    }
    process.once('exit', stopOnExit)

    function interrupt() {
      if (ended || timer) return
      child.kill('SIGINT')
      timer = setTimeout(() => child.kill('SIGKILL'), 1500)
    }

    async function verify() {
      if (ended || signal.aborted) return
      try {
        const status = await read(['status', '--json'])
        const state = await read(['serve', 'status', '--json'])
        if (!healthy(status, state, upstream, config)) return interrupt()
      } catch {
        return interrupt()
      }
      if (!ended && !signal.aborted) check = setTimeout(verify, 60000)
    }
    let check = setTimeout(verify, 12000)
    signal.addEventListener('abort', interrupt, { once: true })
    child.on('error', reject)
    child.once('close', () => {
      ended = true
      process.removeListener('exit', stopOnExit)
      clearTimeout(check)
      clearTimeout(timer)
      signal.removeEventListener('abort', interrupt)
      resolve()
    })
  })
}

let backoff = 2000
let warned = false
while (!signal.aborted) {
  try {
    const status = await read(['status', '--json'])
    const state = await read(['serve', 'status', '--json'])
    if (ready(status, state, config)) {
      const started = Date.now()
      await serve()
      if (Date.now() - started > 30000) {
        backoff = 2000
        warned = false
      }
    }
  } catch {
    if (signal.aborted) break
  }
  if (signal.aborted) break
  if (!warned) {
    process.stderr.write('DSH_SERVE_WAIT\n')
    warned = true
  }
  await delay(backoff, undefined, { signal }).catch(error => {
    if (!signal.aborted) throw error
  })
  backoff = Math.min(60000, backoff * 2)
}
