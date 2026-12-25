import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { Script } from 'node:vm'
import manifest from '../package.json' with { type: 'json' }

const hostId = '@deepseek-ai/dsh-client-remote-connection'
const localeId = '@deepseek-ai/dsh-client-locale'

function bundle(id, filename) {
  return { id, script: new Script(readFileSync(filename, 'utf8'), { filename }) }
}

function load(browser, { id, script }) {
  const modules = []
  browser.__ModuleLoader__ = { load: entry => modules.push(entry) }
  script.runInNewContext(browser)
  assert.deepEqual(modules.map(entry => entry.id), [id])
  // No rendering, live connection or polling. Provide only client imports used during registration.
  return modules[0].factory(name => {
    if (name === 'react') return { forwardRef: render => render }
    if (name === '@deepseek-ai/dsh-client-store') return {
      createSnapshotStore: state => ({
        getSnapshot: () => state, subscribe() {},
        set(next) { state = next }, update(fn) { state = fn(state) },
      }),
    }
    return {}
  })
}

async function check(bundles, platform, order) {
  const browser = { navigator: { languages: ['en'] }, location: { origin: 'https://example.test' }, AbortController }
  browser.window = browser
  if (platform === 'Desktop') browser.dshDesktop = { protocolVersion: 1 }
  const { LocaleRuntime } = load(browser, bundles.locale)
  const mounts = []
  const locale = new LocaleRuntime({ emit() {} })
  const pending = []
  const deviceHub = []
  const specs = { 'settings.section': {}, 'shell.overlay': {} }
  const registrations = new Map()
  for (const owner of order) {
    const entry = load(browser, bundles[owner])
    function record(key) {
      if (!registrations.has(key)) registrations.set(key, [])
      registrations.get(key).push(owner)
    }
    const ctx = {
      locale: {
        bind: locale.bind.bind(locale),
        register(ns, ...args) {
          record(`locale:${ns}`)
          return locale.register(ns, ...args)
        },
      },
      effect: start => start(),
      on: name => record(name),
      get: () => ({ generation: { subscribe() {}, getSnapshot() {} } }),
      remote: {
        remoteConnection: {},
        deviceHub: {},
        $mount(info) {
          mounts.push([owner, info.package])
          for (const activate of pending.splice(0)) activate()
        },
      },
      inject(names, activate) {
        if (names.includes('remote:deviceHub')) return deviceHub.push(() => activate(ctx))
        if (!names.includes('remote:remoteConnection')) return
        if (mounts.length) activate(ctx)
        else pending.push(() => activate(ctx))
      },
      remoteAccess: {
        whenAccess(method, activate) {
          if (method === 'remoteConnection/pairingRequests' || method === 'deviceHub/list') Array.from(activate())
        },
      },
      resources: { register(provider) { record(provider.protocol) } },
      slots: {
        spec: name => specs[name],
        inject: (name, register) => specs[name] && register(),
        register({ name, id, children }) {
          Object.assign(specs, children)
          record(id ? `${name}/${id}` : name)
        },
      },
    }
    await entry.apply(ctx)
  }
  assert.deepEqual(mounts, [['host', hostId]], 'Only the host should mount the Remote, exactly once')
  // The optional device service may arrive after the settings extension slot.
  for (const activate of deviceHub) activate()
  const expected = platform === 'Desktop' ? 'plugin' : 'host'
  for (const key of ['locale:remoteConnection', 'settings.section/remote-connection', 'settings.remoteConnection.content',
    'locale:remoteDevices', 'settings.remoteConnection.extensions/devices', 'shell.overlay/remote-connection-device-logout',
    'connection/reset', 'shell.overlay/remote-connection-copy',
    'device-pairing', 'shell.overlay/remote-connection-pairing-notice']) {
    assert.deepEqual(registrations.get(key), [expected], `Expected one ${key} from ${expected}`)
  }
}

const [root] = process.argv.slice(2)
if (!root || process.argv.length !== 3) {
  console.error('Usage: npm run check:compat -- <built DSH checkout>')
  process.exit(1)
}
const client = name => join(root, 'packages/client', name, 'lib/client.js')
let bundles
try {
  bundles = {
    locale: bundle(localeId, client('locale')),
    host: bundle(hostId, client('remote-connection')),
    plugin: bundle(manifest.name, join(import.meta.dirname, '..', manifest.exports['./client'])),
  }
} catch (error) {
  console.error(`Cannot load client builds: ${error.message}`)
  process.exit(1)
}
for (const platform of ['Desktop', 'Web']) {
  for (const order of [['plugin', 'host'], ['host', 'plugin']]) {
    const label = `${platform} ${order.join(' -> ')}`
    try {
      await check(bundles, platform, order)
      console.log(`${label}: OK`)
    } catch (error) {
      console.error(`${label}: ${error.message}`)
      process.exitCode = 1
    }
  }
}
