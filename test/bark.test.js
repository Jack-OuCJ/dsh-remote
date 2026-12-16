/** Local Host simulations; no filesystem reads, real timers for approval, or HTTP requests. */
import assert from 'node:assert/strict'
import { constants } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { setImmediate as flush } from 'node:timers/promises'
import test from 'node:test'
import { installBark } from '../lib/bark.js'

const key = 'fake-device-key_123'
function host(t, overrides = {}) {
  const listeners = new Map(), cleanups = [], calls = [], warnings = [], pending = []
  const session = { id: 'private-id', header: { cwd: '/private', name: 'private-title' } }
  const file = { text: key + '\r\n', mode: 0o100600, uid: process.getuid(), regular: true, closed: 0 }
  const ctx = {
    effect(setup) { cleanups.push(setup()) },
    on(name, fn) { listeners.set(name, fn); cleanups.push(() => listeners.delete(name)) },
    typertGateway: { getPendingRemoteEvents: () => pending },
  }
  async function dispose() { for (const cleanup of cleanups.splice(0).reverse()) await cleanup() }
  t.after(dispose)
  installBark(ctx, {
    async open(path, flags) {
      file.path = path
      file.flags = flags
      if (file.missing) throw Object.assign(new Error(key), { code: 'ENOENT' })
      return {
        async stat() { return { ...file, size: Buffer.byteLength(file.text), isFile: () => file.regular } },
        async read(buffer) { return { bytesRead: buffer.write(file.text) } },
        async close() { file.closed++ },
      }
    },
    async fetch(url, options) { calls.push({ url, ...options }); return Response.json({ code: 200 }) },
    warn: (...args) => warnings.push(args),
    delay: async () => {},
    ...overrides,
  })
  function emit(name, ...args) { assert.equal(listeners.get(name)?.(...args), undefined) }
  function status(status) { emit('agent/status', { agent: { session }, status }) }
  function event(type, data) { emit('session/event', session, { type, data }) }
  function end(kind, turn = 1) { event('turn/end', { turn, reason: { kind, error: 'secret' } }) }
  function finish(kind, turn) { status('running'); end(kind, turn); status('idle') }
  return { session, file, calls, warnings, listeners, pending, emit, status, event, end, finish, dispose }
}

test('one fixed notification per idle transition, including errors before an end can commit', async t => {
  const h = host(t)
  h.status('idle')
  h.status('running'); h.end('completed'); h.end('completed', 2)
  await flush()
  assert.equal(h.calls.length, 0)
  h.status('idle'); h.status('idle')
  const fail = () => h.emit('agent/error', { agent: { session: h.session }, error: new Error('private') })
  h.status('running'); fail(); fail(); h.end('error', 3); h.status('idle')
  h.status('running'); fail(); h.status('idle')
  h.finish('error', 4)
  for (const kind of ['aborted', 'blocked', 'interrupted', 'forked', 'max-tokens']) h.finish(kind, 5)
  await flush()
  assert.equal(h.calls.length, 4)
  for (const [i, call] of h.calls.entries()) {
    assert.equal(call.url, 'https://api.day.app/push')
    assert.equal(call.method, 'POST')
    assert.equal(call.redirect, 'error')
    assert.deepEqual(call.headers, { 'Content-Type': 'application/json' })
    assert.deepEqual(JSON.parse(call.body), { device_key: key, title: 'DSH', body: i ? '任务失败' : '任务完成' })
  }
  assert.equal(h.file.closed, 4)
  assert.equal(h.file.path, join(homedir(), '.config/dsh-remote/bark.key'))
  assert.ok(h.file.flags & constants.O_NOFOLLOW)
  assert.deepEqual(h.warnings, [])
})

test('only ordinary and rewind sessions in the workspace notify', async t => {
  const h = host(t)
  h.pending.push({ event: 'approval/request', agentId: h.session.id })
  for (const header of [{}, { cwd: '/', origin: 'side' }, { cwd: '/', origin: 'subagent' }, { cwd: '/', delegationDepth: 1 }]) {
    h.session.header = header
    h.event('approval/asked', { id: 'ask' })
    h.finish('completed')
    await flush()
    assert.equal(h.file.path, undefined)
  }
  h.session.header = { origin: 'rewind', parentSession: 'prior', cwd: '/' }
  h.finish('completed')
  await flush()
  assert.equal(h.calls.length, 1)
})

test('only one alert while approval requests overlap; no automatic decisions or other agents', async t => {
  const h = host(t)
  const ask = id => h.event('approval/asked', { id, reason: 'secret' })
  const decide = id => h.event('approval/decided', { id })
  h.pending.push({ event: 'approval/request', agentId: 'other' }, { event: 'user-questions/request', agentId: h.session.id })
  ask('a'); await flush(); decide('a')
  h.pending.push({ event: 'approval/request', agentId: h.session.id })
  ask('b'); decide('b'); await flush()
  assert.equal(h.calls.length, 0)
  ask('c'); ask('c'); ask('d'); await flush(); decide('c'); decide('d')
  ask('e'); await flush()
  assert.equal(h.calls.length, 2)
  for (const call of h.calls) assert.deepEqual(JSON.parse(call.body), { device_key: key, title: 'DSH', body: '等待授权' })
})

test('missing, public, foreign, nonregular and malformed keys stay local', async t => {
  for (const patch of [{ missing: true }, { mode: 0o644 }, { mode: 0o400 }, { uid: -1 }, { regular: false },
    { text: '' }, { text: key + '\n\n' }, { text: key + '\na' }, { text: 'https://example.test/key' }, { text: 'a'.repeat(1024) }]) {
    const h = host(t)
    Object.assign(h.file, patch)
    h.finish('completed'); await flush()
    assert.equal(h.calls.length, 0)
    assert.equal(h.file.closed, patch.missing ? 0 : 1)
    assert.equal(h.warnings.length, patch.missing ? 0 : 1)
    assert.ok(!JSON.stringify(h.warnings).includes(key))
  }
})

test('network and application failures do not retry or expose secrets', async t => {
  for (const result of [new Error(key), Response.json({ code: 200 }, { status: 503 }), Response.json({ code: 400, message: key })]) {
    let count = 0
    const h = host(t, { async fetch() { count++; if (result instanceof Error) throw result; return result } })
    h.finish('completed'); await flush()
    assert.equal(count, 1)
    assert.equal(h.warnings.length, 1)
    assert.ok(!JSON.stringify(h.warnings).includes(key))
  }
})

test('unload removes listeners, aborts and awaits pending delivery', async t => {
  const done = Promise.withResolvers()
  let signal
  const h = host(t, { fetch(url, options) { signal = options.signal; return done.promise } })
  h.finish('completed'); await flush()
  assert.equal(signal.aborted, false)
  let released = false
  const release = h.dispose().then(() => { released = true })
  await flush()
  assert.equal(signal.aborted, true)
  assert.equal(released, false)
  done.reject(signal.reason); await release
  assert.equal(h.listeners.size, 0)
  assert.deepEqual(h.warnings, [])
})
