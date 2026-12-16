import { parseConfig } from '../lib/config.js'

// JSON is a YAML subset. Do not interpolate user values into executable loader expressions.
export function patch(name, local) {
  const entry = { id: 'desktop-remote-settings', name }
  const rows = []
  if (local !== undefined) {
    const { logoutRealm, ...settings } = local
    if (typeof logoutRealm !== 'string' || !/^[a-zA-Z0-9:._-]{1,100}$/.test(logoutRealm)) throw new Error('Invalid logoutRealm')
    if (Object.keys(settings).some(key => !['hostname', 'nodeID', 'cli'].includes(key))) throw new Error('Unexpected local option')
    entry.config = parseConfig(settings)
    rows.push({ id: 'remote-connection', name: '@deepseek-ai/dsh-client-remote-connection', config: { logoutRealm } })
  }
  return JSON.stringify([...rows, { insert: [entry] }], null, 2) + '\n'
}
