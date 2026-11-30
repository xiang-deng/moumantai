/**
 * Detect local network addresses (Tailscale, LAN IPv4, loopback) for pairing
 * Phone, Wear OS, PWA, and ESP32 devices against the Moumantai device socket.
 */
import os from 'node:os'
import type { CompanionInterfaceAddress } from './types.ts'

function isTailscaleIp(ip: string): boolean {
  // Tailscale CGNAT range: 100.64.0.0/10 (100.64.x.x – 100.127.x.x)
  const parts = ip.split('.').map(Number)
  return parts.length === 4 && parts[0] === 100 && parts[1]! >= 64 && parts[1]! <= 127
}

export function detectDeviceAddresses(
  boundHost: string,
  port: number,
): CompanionInterfaceAddress[] {
  const seen = new Set<string>()
  const results: CompanionInterfaceAddress[] = []

  const add = (name: string, address: string, kind: CompanionInterfaceAddress['kind']): void => {
    if (!address || seen.has(address)) return
    seen.add(address)
    results.push({
      name,
      address,
      kind,
      wsUrl: `ws://${address}:${String(port)}`,
      httpUrl: `http://${address}:${String(port)}`,
    })
  }

  if (boundHost !== '127.0.0.1' && boundHost !== '::1' && boundHost !== 'localhost') {
    add('bound', boundHost, isTailscaleIp(boundHost) ? 'tailscale' : 'lan')
  }

  const ifaces = os.networkInterfaces()
  for (const [name, entries] of Object.entries(ifaces)) {
    if (!entries) continue
    for (const entry of entries) {
      if (entry.family !== 'IPv4' || entry.internal) continue
      const kind = isTailscaleIp(entry.address) ? 'tailscale' : 'lan'
      add(name, entry.address, kind)
    }
  }

  add('loopback', '127.0.0.1', 'loopback')

  // Order: Tailscale first, then LAN, then loopback
  const rank: Record<CompanionInterfaceAddress['kind'], number> = {
    tailscale: 0,
    lan: 1,
    loopback: 2,
  }
  return results.sort((a, b) => rank[a.kind] - rank[b.kind])
}
