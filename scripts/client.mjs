import { createHash } from 'node:crypto'

// Pin the local DSH 0.3.0-rc.2 client. Refuse changes to its ABI instead of patching unknown code.
export function desktopClient(source, name) {
  const sha = createHash('sha256').update(source).digest('hex')
  if (sha !== '8683c1176b254ca7f6f0b5eedffc0a3cc92fe56b0ad0f991f58b6a6329edf2f3') throw new Error('Review upstream client before updating the adapter')
  const edits = [
    ['load({id:`@deepseek-ai/dsh-client-remote-connection`', 'load({id:`' + name + '`'],
    ['await ctx.remote.$mount(TYPERT_REMOTE);', "if(!('dshDesktop' in globalThis)||ctx.slots.spec('settings.remoteConnection.content'))return;"],
    // Cordis associated-service keys changed in 0.4; property access stays dotted.
    ['ctx.inject([`remote.deviceHub`]', 'ctx.inject([`remote:deviceHub`]'],
    ['ctx.inject([`remote.remoteConnection`]', 'ctx.inject([`remote:remoteConnection`]'],
    ['//# sourceMappingURL=client.js.map', ''],
  ]
  for (const [from, to] of edits) {
    if (source.split(from).length !== 2) throw new Error('Expected one client edit site: ' + from)
    source = source.replace(from, to)
  }
  return source.trimEnd() + '\n'
}
