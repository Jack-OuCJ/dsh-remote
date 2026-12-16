import assert from 'node:assert/strict'
import { EventEmitter, once } from 'node:events'
import { createServer } from 'node:http'
import { test } from 'node:test'
import { healthy, privateHeaders, ready, secure, startGuard, target } from '../lib/serve.js'

const hostname = 'desktop.example.ts.net'
const config = { hostname, nodeID: 'nExampleCNTRL', cli: '/example/tailscale' }
const online = {
  BackendState: 'Running',
  Self: { Online: true, ID: config.nodeID, DNSName: hostname + '.' },
  CertDomains: [hostname],
}
const origin = 'http://127.0.0.1:12345'

test('serve only on expected device with a certificate and free port', () => {
  assert.ok(ready(online, {}, config))
  assert.ok(ready(online, { TCP: { 8443: { HTTPS: true } } }, config))
  for (const state of [null, [], { AllowFunnel: { foo: true } }, { TCP: { 443: {} } },
    { Web: { 'test:443': {} } }, { Foreground: { test: { TCP: { 443: {} } } } }]) {
    assert.ok(!ready(online, state, config))
  }
  for (const update of [{ BackendState: 'Stopped' }, { Self: { ...online.Self, ID: 'other' } },
    { CertDomains: null }, { CertDomains: 'not-' + hostname }, { Self: { ...online.Self, Online: false } },
    { Self: { ...online.Self, DNSName: 'other.example.ts.net.' } }]) {
    assert.ok(!ready({ ...online, ...update }, {}, config))
  }
})

test('only the local Desktop origin can be forwarded', () => {
  for (const uri of [origin + '/test', 'http://[::]:12', 'http://localhost:9876',
    'https://127.0.0.1:9876', 'http://a@127.0.0.1:9876', origin + '?x', 'http://127.0.0.1']) {
    assert.throws(() => target(uri))
  }
})

function fakeChild() {
  const child = new EventEmitter()
  child.stdin = new EventEmitter()
  child.stderr = new EventEmitter()
  child.stdin.end = () => child.emit('close', 0)
  return child
}

test('Desktop reloads with different ports, passes only public settings, retires each helper', async () => {
  const starts = []
  let closed = 0
  const launch = (exe, args, options) => {
    assert.equal(exe, process.execPath)
    assert.match(args[0], /guard\.js$/)
    assert.equal(args.length, 3)
    assert.deepEqual(JSON.parse(args[2]), config)
    assert.deepEqual(Object.keys(options.env).sort(), ['ELECTRON_RUN_AS_NODE', 'HOME', 'PATH'])
    starts.push([args[1], options.env.ELECTRON_RUN_AS_NODE])
    return fakeChild().once('close', () => closed++)
  }
  for (const port of [12345, 23456]) {
    await startGuard(`http://127.0.0.1:${port}/`, { ...config, token: 'excluded' }, assert.fail, launch)()
  }
  assert.deepEqual(starts, [[origin, '1'], ['http://127.0.0.1:23456', '1']])
  assert.equal(closed, 2)
})

test('preserve auth response and enforce HTTPS only on private domain', async () => {
  const middleware = privateHeaders(hostname)
  const http = createServer((req, res) => {
    const host = req.url === '/local' ? 'localhost' : req.url === '/raw' ? hostname + ':443' : hostname
    return middleware({ headers: { host } }, res, async () => {
      if (req.url === '/set') {
        res.setHeader('Set-Cookie', 'a=1; HttpOnly')
        res.writeHead(401, {})
      } else if (req.url === '/raw') {
        res.writeHead(401, 'Unauthorized', ['Set-Cookie', 'a=1; HttpOnly'])
      } else {
        res.writeHead(401, { 'set-cookie': ['a=1; HttpOnly', 'b=2; Secure'] })
      }
      res.end('login')
    })
  })
  http.listen(0, '127.0.0.1')
  await once(http, 'listening')
  try {
    for (const path of ['/local', '/remote', '/set', '/raw']) {
      const res = await fetch('http://127.0.0.1:' + http.address().port + path)
      assert.equal(res.status, 401)
      assert.equal(await res.text(), 'login')
      assert.equal(res.headers.get('strict-transport-security'), path === '/local' ? null : 'max-age=2592000')
      assert.equal(res.headers.getSetCookie()[0], path === '/local' ? 'a=1; HttpOnly' : 'a=1; HttpOnly; Secure')
      if (path === '/remote') assert.equal(res.headers.getSetCookie()[1], 'b=2; Secure')
    }
  } finally {
    http.closeAllConnections()
    await new Promise(resolve => http.close(resolve))
  }
  assert.equal(secure('a=1; secure; HttpOnly'), 'a=1; secure; HttpOnly')
})

test('deny changed node, target, competing listener or Funnel during a running session', () => {
  const web = hostname + ':443'
  const own = { TCP: { 443: { HTTPS: true } }, Web: { [web]: { Handlers: { '/': { Proxy: origin } } } } }
  const state = { Foreground: { live: own } }
  assert.ok(healthy(online, state, origin, config))
  assert.ok(!healthy({ ...online, Self: { ...online.Self, ID: 'other' } }, state, origin, config))
  assert.ok(!healthy(online, state, origin + '1', config))
  assert.ok(!healthy(online, { ...state, AllowFunnel: { [web]: true } }, origin, config))
  assert.ok(!healthy(online, { Foreground: { live: own, other: own } }, origin, config))
  own.AllowFunnel = { [web]: true }
  assert.ok(!healthy(online, state, origin, config))
})

test('unexpected helper exit backs off; unloading cancels scheduled retries', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const children = []
  const launch = () => {
    const child = fakeChild()
    children.push(child)
    return child
  }
  const stop = startGuard(origin, config, () => {}, launch)
  children[0].emit('close')
  t.mock.timers.tick(1999)
  assert.equal(children.length, 1)
  t.mock.timers.tick(1)
  assert.equal(children.length, 2)
  children[1].emit('close')
  await stop()
  t.mock.timers.tick(60000)
  assert.equal(children.length, 2)
})
