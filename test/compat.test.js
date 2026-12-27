import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Script } from 'node:vm'
import { check as checkClients } from '../scripts/check-compat.mjs'
import { desktopClient } from '../scripts/client.mjs'

// The pinned native bundle has no Desktop guard. Restore it for the positive
// fixture; the CLI always takes LocaleRuntime from the requested host.
const conflicting = readFileSync('vendor/remote-connection.cjs', 'utf8')
  .replace('`remote.deviceHub`', '`remote:deviceHub`')
  .replace('`remote.remoteConnection`', '`remote:remoteConnection`')
const mount = 'await ctx.remote.$mount(TYPERT_REMOTE);'
const compatible = conflicting.replace(mount, `${mount}if ('dshDesktop' in globalThis) return;`)
const locale = `window.__ModuleLoader__.load({
  id: '@deepseek-ai/dsh-client-locale',
  factory: () => ({ LocaleRuntime: class {
    registered = new Set()
    register(ns, dictionaries) {
      for (const language of Object.keys(dictionaries)) {
        const key = ns + ':' + language
        if (this.registered.has(key)) throw new Error('duplicate locale ' + key)
        this.registered.add(key)
      }
    }
    bind() { return key => key }
  } })
})`

function check(native) {
  const prefix = join(realpathSync(tmpdir()), 'dsh remote ')
  const dir = mkdtempSync(prefix)
  try {
    for (const [name, source] of [['locale', locale], ['remote-connection', native]]) {
      if (source === undefined) continue
      const lib = join(dir, 'packages/client', name, 'lib')
      mkdirSync(lib, { recursive: true })
      writeFileSync(join(lib, 'client.js'), source)
    }
    return spawnSync(process.execPath, ['scripts/check-compat.mjs', dir], { encoding: 'utf8' })
  } finally {
    if (dir.startsWith(prefix) && realpathSync(dir) === dir) rmSync(dir, { recursive: true })
  }
}

test('requires an explicit host checkout instead of skipping the integration check', () => {
  const result = spawnSync(process.execPath, ['scripts/check-compat.mjs'], { encoding: 'utf8' })
  assert.notEqual(result.status, 0)
  assert.match(result.stderr, /Usage: npm run check:compat/)
})

test('reports a missing native build before running any combination', () => {
  const result = check(undefined)
  assert.equal(result.status, 1)
  assert.match(result.stderr, /ENOENT.*remote-connection.*client.js/)
  assert.equal(result.stdout, '')
  assert.equal(result.stderr.match(/ENOENT/g).length, 1)
})

test('detects the Desktop duplicate with the plugin registered first', () => {
  const result = check(conflicting)
  assert.equal(result.status, 1)
  assert.match(result.stderr, /Desktop plugin -> host: duplicate locale remoteConnection:en/)
  assert.match(result.stderr, /Desktop host -> plugin: .*from plugin/)
})

test('rejects a missing Web remoteConnection dictionary', () => {
  const result = check(compatible.replace('locale.register(`remoteConnection`', 'locale.register(`other`'))
  assert.equal(result.status, 1)
  assert.match(result.stderr, /Web.*locale:remoteConnection/)
})

test('rejects a Web settings entry with the wrong id', () => {
  const result = check(compatible.replace('id:`remote-connection`', 'id:`other`'))
  assert.equal(result.status, 1)
  assert.match(result.stderr, /Web.*settings.section\/remote-connection/)
})

test('detects stale device injection even if the Web pairing UI registers', () => {
  const result = check(compatible.replace('`remote:deviceHub`', '`remote.deviceHub`'))
  assert.equal(result.status, 1)
  assert.match(result.stderr, /Web.*locale:remoteDevices/)
})

test('rejects a missing settings content slot instead of activating an orphaned provider', () => {
  const result = check(compatible.replace('children:{"settings.remoteConnection.content"', 'children:{"settings.other.content"'))
  assert.equal(result.status, 1)
  assert.match(result.stderr, /Web.*settings\.remoteConnection\.content/)
})

test('checks Desktop and Web in both orders with the native Desktop guard', () => {
  const result = check(compatible)
  assert.equal(result.status, 0, result.stderr)
  for (const scenario of ['Desktop plugin -> host', 'Desktop host -> plugin', 'Web plugin -> host', 'Web host -> plugin']) {
    assert.ok(result.stdout.includes(`${scenario}: OK`), result.stdout)
  }
})

test('rejects missing Web pairing notices even when the dictionary succeeds', () => {
  const result = check(compatible.replace('remote-connection-pairing-notice', 'other-notice'))
  assert.equal(result.status, 1)
  assert.match(result.stderr, /Web plugin -> host: .*pairing-notice/)
  assert.match(result.stderr, /Web host -> plugin: .*pairing-notice/)
})

test('rejects a Desktop early return that skips mounting the Remote', () => {
  const result = check(compatible.replace(mount, ''))
  assert.equal(result.status, 1)
  assert.match(result.stderr, /Desktop.*Remote/)
})

test('exercises owner pairing decisions rather than just checking registration', async () => {
  const source = readFileSync('vendor/remote-connection.cjs', 'utf8')
  const bundles = {
    locale: {id: '@deepseek-ai/dsh-client-locale', script: new Script(locale)},
    host: {id: '@deepseek-ai/dsh-client-remote-connection', script: new Script(compatible)},
    plugin: {id: 'dsh-remote', script: new Script(desktopClient(source, 'dsh-remote'))},
  }
  await checkClients(bundles, 'Desktop', ['plugin', 'host'])
  await checkClients(bundles, 'Web', ['host', 'plugin'])
  bundles.host.script = new Script(compatible.replace('approval.decide(id,decision)', 'approval.decide(id,`allow`)'))
  await assert.rejects(checkClients(bundles, 'Web', ['host', 'plugin']), /denied/)
})
