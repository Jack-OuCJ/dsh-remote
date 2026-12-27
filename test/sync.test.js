import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { setImmediate as flush } from 'node:timers/promises'
import { runInNewContext } from 'node:vm'

function fixture(t, overrides = {}) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  const state = { generation: {id: 1}, running: true, host: {running: true, cursor: 7},
    repairs: 0, probes: 0, selected: true, signals: [], phase: 'ready', refreshes: 0, hostTitle: 'Latest' }
  const events = {revision: 1, entries: [{type: 'event', event: {seq: 7}}, {type: 'transient', event: {seq: 8}}]}
  const binding = {sessionId:'s', eventSource: {getSnapshot: () => events},
    session: {getSnapshot: () => ({running:state.running,openState:state.openState ?? 'open'})}}
  const window = new EventTarget(), document = new EventTarget(), navigator = {onLine:true}
  let plugin, dispose, listener, start, stop
  const grant = () => { stop ??= start?.() }
  const revoke = () => { stop?.(); stop = undefined }
  window.__ModuleLoader__ = {load(entry) {
    assert.equal(entry.id,'@local/dsh-remote-sync')
    plugin = entry.factory(name => {
      assert.equal(name, '@deepseek-ai/dsh-api-gateway/client')
      return { isRemoteStreamCarrierFailure: error => error instanceof Error && !error.isDSHRemoteError
        && error.code === 'gateway/carrier-lost' }
    })
  }}
  runInNewContext(readFileSync('sync/client.js','utf8'), {window, document, navigator, AbortController,
    performance: {now: () => Date.now()}, location: {protocol:'https:',hostname:'device.tail.ts.net'},
    setTimeout, clearTimeout, ...overrides})
  const generation = {getSnapshot: () => state.generation, subscribe(fn) { listener = fn; return () => {listener = null} }}
  plugin.apply({
    remoteAccess: { whenAccess(action, activate) {
      assert.equal(action, 'session/list')
      start = activate
      grant()
      dispose = () => { revoke(); start = undefined }
      return dispose
    } },
    connection: {
      generation,
      state: {getSnapshot: () => state.connectionState},
      reconnect() { state.repairs++; state.generation = undefined; listener() },
    },
    get(name) {
      assert.equal(name, 'workspaces')
      return {list: {getSnapshot: () => state.workspace ?? {phase: 'ready', state: 'idle'}}}
    },
    sessions: {
      list: {getSnapshot: () => ({phase: state.phase, byId: state.phase === 'pending' ? {} : {
        s: {id:'s',title:state.title,retainedBy:{mainView:+state.selected}},
      }})},
      binding: () => binding,
      async refresh() {
        state.refreshes++
        const owner = state.generation
        if (state.rejectList) throw new Error('network unavailable')
        if (state.listWait) await state.listWait
        if (owner !== state.generation) return
        // DSH folds list RPC failures into state; the promise can still fulfill.
        if (state.unreachable) return
        state.phase = 'ready'
        state.title = state.hostTitle
      },
    },
    remote:{session:{async *observeState({sessionId},signal) {
      assert.equal(sessionId,'s'); state.probes++; state.signals.push(signal)
      if (state.error) throw Object.assign(Error('refused'), {code:state.error}, state.failure)
      yield await state.host
    }}},
    effect(fn) { dispose = fn() },
  })
  t.after(() => dispose?.())
  return {plugin,state,events,window,document,navigator,dispose,grant,revoke,change:()=>listener?.(),
    tick: async ms => {t.mock.timers.tick(ms); await flush()}}
}

test('injects remote:session and cancels observeState on suspension before a late frame arrives', async t => {
  const {plugin,state,document,tick} = fixture(t)
  assert.deepEqual([...plugin.inject], ['connection', 'sessions', 'remote', 'remote:session', 'remoteAccess'])
  const first = Promise.withResolvers()
  state.host = first.promise
  await tick(200)
  assert.equal(state.signals[0].aborted, false)
  document.hidden = true
  document.dispatchEvent(new Event('visibilitychange'))
  assert.equal(state.signals[0].aborted, true)
  document.hidden = false
  state.host = {cursor: 7, running: true}
  document.dispatchEvent(new Event('visibilitychange'))
  await tick(200)
  first.resolve({cursor: 9, running: false})
  await tick(0)
  await tick(1200)
  assert.equal(state.probes, 2)
  assert.equal(state.repairs, 0)
})

test('a failed first list recovers titles without a selected session or an online event', async t => {
  const {state,tick} = fixture(t)
  state.selected = false
  state.phase = 'pending'
  state.unreachable = true
  await tick(200)
  assert.equal(state.title, undefined)
  state.unreachable = false
  await tick(4000)
  assert.equal(state.title, 'Latest')
  assert.equal(state.probes, 0)
  assert.equal(state.repairs, 0)
})

test('revoking session/list aborts probes and retires watchdogs until access returns', async t => {
  const {state,tick,window,revoke,grant} = fixture(t)
  const stale = Promise.withResolvers()
  state.host = stale.promise
  state.listWait = new Promise(() => {})
  await tick(200)
  revoke()
  assert.equal(state.signals[0].aborted, true)
  window.dispatchEvent(new Event('focus'))
  await tick(60000)
  assert.equal(state.repairs, 0)
  assert.equal(state.refreshes, 1)
  assert.equal(state.probes, 1)
  state.generation = {id: 2}
  state.listWait = undefined
  state.host = {cursor: 7, running: true}
  grant()
  await tick(200)
  stale.resolve({cursor: 12, running: false})
  await tick(0)
  await tick(1200)
  assert.equal(state.title, 'Latest')
  assert.equal(state.probes, 2)
  assert.equal(state.repairs, 0)
})

test('a stuck first workspace frame blocks selection even when session titles arrived', async t => {
  const {state,tick,change} = fixture(t)
  state.selected = false
  state.workspace = {phase: 'pending', state: 'loading'}
  await tick(200)
  assert.equal(state.title, 'Latest')
  await tick(32000)
  assert.equal(state.repairs, 1)
  state.generation = {id: 2}
  state.workspace = {phase: 'ready', state: 'idle'}
  state.selected = true
  change()
  await tick(200)
  assert.equal(state.probes, 1)
  state.selected = false
  await tick(60000)
  await tick(60000)
  assert.equal(state.repairs, 1)
})

test('wake refreshes titles even with a matching cursor and retries after a silent VPN switch', async t => {
  const {state,tick,window,document} = fixture(t)
  await tick(200)
  assert.equal(state.title, 'Latest')
  document.hidden = true
  document.dispatchEvent(new Event('visibilitychange'))
  state.hostTitle = 'Renamed'
  await tick(120000)
  assert.equal(state.refreshes, 1)
  document.hidden = false
  document.dispatchEvent(new Event('visibilitychange'))
  for (const name of ['pageshow','focus','online']) window.dispatchEvent(new Event(name))
  await tick(200)
  assert.equal(state.title, 'Renamed')
  assert.equal(state.refreshes, 2)
  state.hostTitle = 'After VPN'
  state.unreachable = true
  window.dispatchEvent(new Event('online'))
  await tick(200)
  assert.equal(state.title, 'Renamed')
  state.unreachable = false
  await tick(60000)
  assert.equal(state.title, 'After VPN')
  assert.equal(state.repairs, 0)
})

test('a stuck list releases its generation; late settlement cannot start a second refresh loop', async t => {
  const {state,tick,change,dispose} = fixture(t)
  const old = Promise.withResolvers()
  state.phase = 'pending'
  state.listWait = old.promise
  await tick(200)
  await tick(30000)
  assert.equal(state.repairs, 1)
  state.listWait = null
  state.generation = {id: 2}
  change()
  await tick(200)
  assert.equal(state.title, 'Latest')
  old.resolve()
  await tick(0)
  await tick(60000)
  assert.equal(state.refreshes, 3)
  dispose()
  await tick(60000)
  assert.equal(state.refreshes, 3)
})

test('the list waits for a generation and offline cancels a rejected read’s retry', async t => {
  const {state,tick,change,navigator,window} = fixture(t)
  state.generation = undefined
  await tick(30000)
  assert.equal(state.refreshes, 0)
  state.generation = {id: 1}
  state.rejectList = true
  change()
  await tick(200)
  navigator.onLine = false
  window.dispatchEvent(new Event('offline'))
  await tick(60000)
  assert.equal(state.refreshes, 1)
  navigator.onLine = true
  window.dispatchEvent(new Event('online'))
  await tick(200)
  state.rejectList = false
  await tick(4000)
  assert.equal(state.title, 'Latest')
  assert.equal(state.repairs, 0)
})

test('pageshow wakes an offline controller after a missed online event without interrupting handshakes', async t => {
  const {state,window,navigator,change,tick} = fixture(t)
  state.generation = undefined
  state.connectionState = 'disconnected'
  navigator.onLine = false
  window.dispatchEvent(new Event('offline'))
  await tick(60000)
  assert.equal(state.repairs, 0)
  navigator.onLine = true
  window.dispatchEvent(new Event('pageshow'))
  await tick(200)
  assert.equal(state.repairs, 1)
  state.connectionState = 'connecting'
  await tick(60000)
  assert.equal(state.repairs, 1)
  state.generation = {id: 2}
  state.connectionState = 'connected'
  change()
  await tick(200)
  assert.equal(state.title, 'Latest')
  assert.equal(state.probes, 1)
})

test('foreground catches missed completion, coalesces wakeups and never reloads the page', async t => {
  const {state,window,document,tick,events,change} = fixture(t)
  await tick(200); assert.equal(state.probes,1); assert.ok(state.signals[0].aborted)
  document.hidden=true; document.dispatchEvent(new Event('visibilitychange'))
  state.host={cursor:9,running:false}; await tick(60000); assert.equal(state.probes,1)
  document.hidden=false; document.dispatchEvent(new Event('visibilitychange'))
  for (const name of ['pageshow','online','focus']) window.dispatchEvent(new Event(name))
  await tick(200); assert.equal(state.probes,2); await tick(1200)
  assert.equal(state.repairs,1)
  events.entries.push({type:'event',event:{seq:9}}); state.running=false; state.generation={id:2}; change()
  await tick(200); await tick(1200); assert.equal(state.repairs,1); assert.equal(state.probes,3)
})

test('a stale running flag alone triggers repair; an event caught up during grace does not', async t => {
  const {state,tick,window} = fixture(t)
  state.host={cursor:7,running:false}; await tick(200); state.running=false; await tick(1200)
  assert.equal(state.repairs,0); state.running=true; window.dispatchEvent(new Event('focus'))
  await tick(200); await tick(1200); assert.equal(state.repairs,1)
})

test('a responding socket cannot mask a stuck history opening after the network returns', async t => {
  const {state,tick,window,events,change} = fixture(t)
  state.openState = 'loading'
  state.host = {cursor: 9, running: false}
  window.dispatchEvent(new Event('online'))
  await tick(200)
  await tick(10000)
  await tick(10000)
  assert.equal(state.repairs, 0)
  await tick(10000)
  await tick(1200)
  assert.equal(state.repairs, 1)
  // Gateway resumes the follow stream on replacement, independent of the catalog pull.
  state.generation = {id: 2}
  change()
  await tick(200)
  state.openState = 'open'
  events.entries.push({type: 'event', event: {seq: 9}})
  state.running = false
  await tick(30000)
  await tick(1200)
  assert.equal(state.repairs, 1)
})

test('a slow opening gets a new deadline on progress and may finish during grace', async t => {
  const {state,tick,events} = fixture(t)
  state.openState = 'loading'
  await tick(200)
  await tick(20000)
  events.revision++
  await tick(10000)
  await tick(10000)
  await tick(1200)
  assert.equal(state.repairs, 0)
  await tick(20000)
  state.openState = 'open'
  await tick(1200)
  assert.equal(state.repairs, 0)
})

test('a congested history opening and state probe share the longer retry window', async t => {
  const {state,tick,change} = fixture(t)
  state.openState = 'loading'
  state.host = new Promise(() => {})
  await tick(200)
  for (let i = 0; i < 30; i++) await tick(1000)
  assert.equal(state.repairs, 0)
  for (let i = 0; i < 12; i++) await tick(1000)
  assert.equal(state.repairs, 1)
  state.generation = {id: 2}
  change()
  await tick(200)
  for (let i = 0; i < 40; i++) await tick(1000)
  assert.equal(state.repairs, 1)
  state.openState = 'open'
  state.host = {cursor: 7, running: true}
  await tick(30000)
  assert.equal(state.repairs, 1)
})

test('a retained open window allows a slow replacement history to arrive before another reconnect', async t => {
  const {state,tick,change,events} = fixture(t)
  await tick(200)
  state.host = new Promise(() => {})
  state.generation = {id: 2}
  change()
  await tick(200)
  for (let i = 0; i < 40; i++) await tick(1000)
  assert.equal(state.repairs, 0)
  events.entries.push({type: 'event', event: {seq: 9}})
  events.revision++
  state.host = {cursor: 9, running: true}
  for (let i = 0; i < 30; i++) await tick(1000)
  assert.equal(state.repairs, 0)
  state.error = 'gateway/carrier-lost'
  for (let i = 0; i < 12; i++) await tick(1000)
  assert.equal(state.repairs, 1)
})

test('a quiet, half-open mux gets replaced without waiting for browser offline', async t => {
  const {state,tick} = fixture(t)
  await tick(200); state.host=new Promise(()=>{}); await tick(10000)
  await tick(5000); await tick(500); assert.equal(state.repairs,0); await tick(5000)
  assert.equal(state.repairs,1); assert.ok(state.signals[1].aborted && state.signals[2].aborted)
})

test('one slow probe does not interrupt a healthy session; repeated carrier errors recover', async t => {
  const {state,tick} = fixture(t)
  const healthy = state.host; state.host = new Promise(()=>{}); await tick(200); await tick(5000)
  state.host=healthy; await tick(500); assert.equal(state.repairs,0)
  state.error='gateway/carrier-lost'; await tick(10000); await tick(500); assert.equal(state.repairs,1)
})

test('an RC.1 RemoteError is terminal even when its code matches a local carrier loss', async t => {
  const {state,tick} = fixture(t)
  state.error = 'gateway/carrier-lost'
  state.failure = {name: 'RemoteError', isDSHRemoteError: true, details: {}}
  await tick(200)
  await tick(500)
  assert.equal(state.probes, 1)
  assert.equal(state.repairs, 0)
  state.error = 'remote-access/denied'
  await tick(10000)
  await tick(500)
  assert.equal(state.probes, 2)
  assert.equal(state.repairs, 0)
  state.failure = {name: 'NetworkError'}
  state.error = 'offline'
  await tick(10000)
  await tick(500)
  assert.equal(state.repairs, 1)
})

test('new generation, offline, session switch and disposal fence stale probes', async t => {
  const {state,change,window,tick,dispose,navigator} = fixture(t)
  let resolve; state.host = new Promise(r=>{resolve=r}); await tick(200)
  state.generation={id:2}; change(); state.host={cursor:7,running:true}; resolve({cursor:10,running:false})
  await tick(200); await tick(6000); assert.equal(state.repairs,0)
  navigator.onLine=false; window.dispatchEvent(new Event('offline')); await tick(25000); assert.equal(state.probes,2)
  navigator.onLine=true; window.dispatchEvent(new Event('online')); state.host={cursor:10,running:false}
  await tick(200); state.selected=false; await tick(1200); assert.equal(state.repairs,0)
  state.selected=true; window.dispatchEvent(new Event('focus')); await tick(200); dispose()
  window.dispatchEvent(new Event('focus')); await tick(60000); assert.equal(state.repairs,0); assert.equal(state.probes,4)
})

test('fresh live progress, refused reads and cooldown never cause a reconnect loop', async t => {
  const {state,tick,events,change} = fixture(t)
  await tick(200); events.revision++; await tick(10000); assert.equal(state.probes,1)
  state.error=true; await tick(10000); await tick(6000); assert.equal(state.repairs,0)
  state.error=false; state.host={cursor:8,running:true}; await tick(4000); await tick(1200); assert.equal(state.repairs,1)
  state.generation={id:2}; change(); await tick(200); await tick(1200); assert.equal(state.repairs,1)
})

test('Desktop and unrelated origins are untouched', t => {
  assert.equal(fixture(t,{dshDesktop:{}}).dispose,undefined)
})
test('ordinary HTTPS pages do not install the watchdog', t => {
  assert.equal(fixture(t,{location:{protocol:'https:',hostname:'host.example'}}).dispose,undefined)
})
