# Moumantai PWA client

The browser and installable PWA client — a thin React renderer that connects to a
running Moumantai host over WebSocket. See the [root README](../../README.md)
for the project overview and one-time setup.

## Prerequisites

- Toolchain installed (`mise install` from the repo root) and `npm install` run
  from the repo root — the PWA is an npm workspace, not a standalone package.
- **A Moumantai host must be running first** — set it up and start it via the
  [root Quick start](../../README.md#quick-start) (`npx moumantai init`, then
  `npx moumantai start`). The PWA is only a renderer; with no host it has
  nothing to connect to.

## Develop

```bash
task pwa:dev        # or: npm run dev -w clients/pwa
```

The Vite dev server runs on **http://localhost:5174**. The host's device socket
lives on **:3000** (`MOUMANTAI_PORT`) — `clients/pwa/.env.development` sets
`VITE_WS_URL=ws://localhost:3000` so the WebSocket points at the host rather than
at the dev server.

This mode is intentionally local-only: it has no production service worker, is
not installable, and embeds a localhost WebSocket URL. Use the production
Tailscale mode below for another device.

**Host URL resolution** — first hit wins:

| Priority | Source                             | Set via                                                         |
| -------- | ---------------------------------- | --------------------------------------------------------------- |
| 1        | `localStorage.moumantai.serverUrl` | at runtime, in the in-app Settings                              |
| 2        | `VITE_WS_URL`                      | build-time env (`.env.development` ships `ws://localhost:3000`) |
| 3        | same-origin `wss://<host>`         | fallback for deployments that co-serve the PWA and the socket   |

The URL is the host **origin** (`ws://host:3000/`), not a path — the upgrade is
registered on both `/` and `/ws`.

The socket also refuses browser origins it does not recognise: by default the
same host the page already reached, or loopback on any port. Serving the PWA from
a third host means adding its origin to `allowedOrigins` under
`mmt-device-server` in your profile's `cordis.patch.yml` (`npx moumantai config edit`).

## Pairing

Pairing is on by default — the host only accepts allowlisted devices. On first
connect the PWA shows a **pairing code**. Pairing is two commands against the
running host:

```bash
npx moumantai device pair              # opens a 5-minute enrollment window (--minutes N)
npx moumantai device approve <code>    # the 4-character code the PWA is showing
```

For local-only development you can turn pairing off in the host's settings —
that admits _every_ `hello`, so keep it to loopback:

```bash
npx moumantai config edit     # opens your profile's cordis.patch.yml in $VISUAL / $EDITOR
```

```yaml
- id: mmt-device-server
  config:
    pairingRequired: false
```

The file is watched, so the change is in force on the next handshake without a
restart; `npx moumantai config show` prints every knob with the layer it came
from. The port is still `MOUMANTAI_PORT` — the bind address is composition, not
a setting. See the root [Quick start](../../README.md#quick-start) and
[Configuration](../../README.md#configuration).

## Build & test

```bash
task pwa:build      # tsc --noEmit && vite build  (production PWA bundle, incl. the service worker)
task pwa:serve      # build + serve the installable PWA at http://localhost:4173
task pwa:typecheck  # tsc --noEmit
task pwa:test       # tsc --noEmit && vitest run
task pwa:preview    # serve an existing production build locally
```

The Playwright E2E suite is driven from the repo root (`task e2e`), because it
needs a built host and `scripts/with_server.py` to own both processes.

## Secure remote access with Tailscale

For an installable PWA on a phone or another tailnet device, build with the
tailnet WebSocket URL and expose the two loopback services separately:

```bash
# Terminal A
npx moumantai start

# Terminal B
task pwa:serve:tailscale TAILSCALE_HOST=<host>.<tailnet>.ts.net

# Terminal C
tailscale serve --bg --https=443 http://localhost:4173
tailscale serve --bg --https=8443 http://localhost:3000
```

Open `https://<host>.<tailnet>.ts.net`. The production bundle connects to
`wss://<host>.<tailnet>.ts.net:8443`, avoiding mixed content while keeping both
services inside the tailnet. Pair the device as described above.
