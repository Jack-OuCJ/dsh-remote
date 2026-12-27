import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { apply, inject } from '../lib/index.js'
import { desktopClient } from '../scripts/client.mjs'
import { patch } from '../scripts/patch.mjs'
import manifest from '../package.json' with { type: 'json' }
import example from '../remote.example.json' with { type: 'json' }

const { logoutRealm, ...settings } = example

test('generic build starts no tunnel and does not change the login directory', () => {
  const rows = JSON.parse(patch(manifest.name))
  assert.deepEqual(rows, [{ insert: [{ id: 'dsh-remote', name: manifest.name }] }])
  const warnings = []
  apply({ logger: {warn: message => warnings.push(message)} }, {})
  assert.equal(warnings.length, 1)
})

test('local patch retains the device directory and gives the Host only public options', () => {
  const [auth, plugin] = JSON.parse(patch(manifest.name, example))
  assert.equal(auth.id, 'remote-connection')
  assert.deepEqual(auth.config, { logoutRealm })
  assert.deepEqual(plugin.insert[0].config, settings)
  assert.deepEqual(inject, ['webServer', 'typertGateway'])
  const events = [], effects = []
  apply({ on: e => events.push(e), effect: (_, label) => effects.push(label) }, settings)
  assert.deepEqual(events,['webserver/request','session/event','agent/error','agent/status'])
  assert.equal(effects.length, 2)
})

test('reject an unexpected executable, malformed address, extra secrets or missing realm', () => {
  for (const change of [{cli:'/tmp/tailscale'}, {hostname:'https://desktop.example.ts.net'},
    {hostname:'not-ts.net'}, {hostname:'desktop.example.ts.net:8888'}, {nodeID:''},
    {logoutRealm:null}, {token:'not-a-secret'}, {logoutRealm:'test\nfoo'}]) {
    assert.throws(() => patch(manifest.name, {...example, ...change}))
  }
})

test('the patch rejects private or unknown fields; direct Host settings keep ignoring extra keys', () => {
  const registrations = []
  const host = {on: name => registrations.push(name), effect: (_, label) => registrations.push(label)}
  for (const extra of [{token: 'placeholder'}, {allowFunnel: true}]) {
    assert.throws(() => patch(manifest.name, {...example, ...extra}), /Unexpected/)
  }
  apply(host, {...settings, logoutRealm})
  assert.ok(registrations.includes('webserver/request'))
  assert.ok(registrations.includes('desktop-remote: private HTTPS'))
})

test('Desktop adapter changes only the module ID and Cordis keys from 1.1.1 and rejects upstream drift', () => {
  const source = readFileSync('vendor/remote-connection.cjs', 'utf8')
  assert.throws(() => desktopClient(source+' ', manifest.name))
  const output = desktopClient(source, manifest.name)
  assert.equal(output, readFileSync('lib/client.js','utf8'))
  assert.ok(output.includes('load({id:`dsh-remote`'))
  const original = output.replace('load({id:`dsh-remote`', 'load({id:`@local/desktop-remote-settings`')
    .replace('`remote:deviceHub`', '`remote.deviceHub`')
    .replace('`remote:remoteConnection`', '`remote.remoteConnection`')
  assert.equal(createHash('sha256').update(original).digest('hex'), '6fa16503b309c501f874cd6f6614eaaa88d07ae4381603880e53a16d2c412f7f')
})
