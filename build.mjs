import { readFileSync, writeFileSync } from 'node:fs'
import { desktopClient } from './scripts/client.mjs'
import { patch } from './scripts/patch.mjs'
import manifest from './package.json' with { type: 'json' }

const source = readFileSync('vendor/remote-connection.cjs', 'utf8')
const client = desktopClient(source, manifest.name)
const local = process.argv.includes('--local') ? JSON.parse(readFileSync('remote.local.json', 'utf8')) : undefined
const rows = patch(manifest.name, local)
writeFileSync('lib/client.js', client)
writeFileSync(manifest.dsh.bundle.patch, rows, { mode: 0o600 })
