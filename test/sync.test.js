import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { setImmediate as flush } from 'node:timers/promises'
import { runInNewContext } from 'node:vm'

function fixture(t, overrides = {}) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  const state = { generation: {id: 1}, running: true, host: {running: true, cursor: 7},
    repairs: 0, probes: 0, selected: true, signals: [] }
  const events = {revision: 1, entries: [{type: 'event', event: {seq: 7}}, {type: 'transient', event: {seq: 8}}]}
  const binding = {sessionId:'s', eventSource: {getSnapshot: () => events},
    session: {getSnapshot: () => ({running:state.running,openState:'open'})}}
  const window = new EventTarget(), document = new EventTarget(), navigator = {onLine:true}
  let plugin, dispose, listener
  window.__ModuleLoader__ = {load(entry) { assert.equal(entry.id,'@local/dsh-remote-sync'); plugin = entry.factory() }}
  runInNewContext(readFileSync('sync/client.js','utf8'), {window, document, navigator, AbortController,
    performance: {now: () => Date.now()}, location: {protocol:'https:',hostname:'device.tail.ts.net'},
    setTimeout, clearTimeout, ...overrides})
  const generation = {getSnapshot: () => state.generation, subscribe(fn) { listener = fn; return () => {listener = null} }}
  plugin.apply({
    connection: {generation, reconnect() { state.repairs++; state.generation = undefined; listener() }},
    sessions: {list:{getSnapshot: () => ({byId:{s:{id:'s',retainedBy:{mainView:+state.selected}}}})},binding:() => binding},
    remote:{session:{async *observeState({sessionId},signal) {
      assert.equal(sessionId,'s'); state.probes++; state.signals.push(signal)
      if (state.error) throw Object.assign(Error('refused'), {code:state.error})
      yield await state.host
    }}},
    effect(fn) { dispose = fn() },
  })
  t.after(() => dispose?.())
  return {state,events,window,document,navigator,dispose,change:()=>listener?.(),
    tick: async ms => {t.mock.timers.tick(ms); await flush()}}
}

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
