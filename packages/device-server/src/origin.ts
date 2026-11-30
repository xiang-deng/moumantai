/**
 * The `Origin` check on the WebSocket upgrade.
 *
 * A browser attaches `Origin` to a WebSocket handshake and — unlike `fetch` —
 * there is no preflight and no same-origin policy stopping the connection: any
 * page the user happens to have open can open a socket to
 * `ws://<their-lan-ip>:3000` and drive this host's whole device protocol.
 * Nothing about the protocol is authenticated beyond the device allowlist, and a
 * malicious page can claim an approved device id it read off a previous frame.
 * So the upgrade refuses browser origins it does not recognise.
 *
 * A NATIVE client (the Android app, the watch, the ESP32) sends no `Origin` at
 * all, and that is the case the check must not break: absent means "not a
 * browser", which is allowed. This is not a security boundary against a
 * determined attacker with a socket library — it is the boundary against a
 * *browser page*, which is the only caller that can be made to attack on
 * someone else's behalf.
 *
 * @module @moumantai/device-server/origin
 */

/** Hostnames that are always the user's own machine. */
const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]', '::1', '0.0.0.0'])

/**
 * Whether a browser origin may open the device socket.
 *
 * With no `allowedOrigins` configured the rule is "the same host the client
 * already reached us on, or loopback on any port": the PWA is served from the
 * host itself, so its origin's hostname is the `Host` header's hostname, and a
 * developer's `http://localhost:5173` dev server is the other real case. A
 * configured list replaces that rule with an exact match, and `'*'` in the list
 * turns the check off for an operator who knows what they are doing.
 *
 * @param origin - the request's `Origin` header, or `undefined` for a native client.
 * @param host - the request's `Host` header (`10.0.0.5:3000`).
 * @param allowed - `Config.allowedOrigins`.
 * @returns whether the upgrade may proceed.
 */
export function isOriginAllowed(
  origin: string | undefined,
  host: string | undefined,
  allowed: readonly string[] = [],
): boolean {
  // No Origin = not a browser. Every shipped native client is in this case.
  if (origin === undefined || origin === '') return true
  if (allowed.includes('*')) return true
  if (allowed.length > 0) return allowed.includes(origin)

  const originHost = hostnameOf(origin)
  if (originHost === undefined) return false
  if (LOOPBACK.has(originHost)) return true
  const requestHost = hostnameOf(`http://${host ?? ''}`)
  return requestHost !== undefined && requestHost === originHost
}

/**
 * The hostname of an origin or authority, lowercased and without the port.
 *
 * @param value - an absolute URL, or `http://<authority>`.
 * @returns the hostname, or `undefined` when it does not parse.
 */
function hostnameOf(value: string): string | undefined {
  try {
    const url = new URL(value)
    return url.hostname.toLowerCase()
  } catch {
    return undefined
  }
}
