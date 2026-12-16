export interface RemoteConfig {
  readonly hostname: string
  readonly nodeID: string
  readonly cli: string
}

export function parseConfig(input: unknown): RemoteConfig {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Expected a remote configuration object')
  const { hostname, nodeID, cli } = input as Record<string, unknown>
  if (typeof hostname !== 'string' || hostname.length > 253 ||
      !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.){2,}ts\.net$/.test(hostname)) {
    throw new Error('Expected a fully qualified Tailscale MagicDNS hostname')
  }
  if (typeof nodeID !== 'string' || !/^n[A-Za-z0-9_-]{4,100}$/.test(nodeID)) throw new Error('Invalid Tailscale node ID')
  // Only the GUI client is supported. Never run an arbitrary executable from a settings file.
  if (cli !== '/Applications/Tailscale.app/Contents/MacOS/Tailscale') throw new Error('Expected the macOS Tailscale app')
  return { hostname, nodeID, cli }
}
