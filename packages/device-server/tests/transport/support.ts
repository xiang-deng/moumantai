/**
 * A real `ws` client against a real booted host.
 *
 * Nothing here is a double. `bootTestHost()` mounts the composed
 * `moumantai-test` profile in this process — the root web server, the device
 * server on its upgrade route, the admin realm, both planes — and this file
 * only opens sockets to it and decodes what comes back. That is the point: the
 * transport bugs worth catching (framing, ordering, supersede, teardown) all
 * live between the socket and the plane, where a mock has no opinion.
 *
 * @module device-server/tests/transport/support
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomBytes } from 'node:crypto'
import zlib from 'node:zlib'
import { vi } from 'vitest'
import { WebSocket } from 'ws'
import { create, toBinary, fromBinary, type MessageInitShape } from '@bufbuild/protobuf'
import {
  BinaryFrameType,
  ClientHelloSchema,
  ClientMessageSchema,
  DeviceClass,
  DeviceProfileSchema,
  DeviceShape,
  ServerMessageSchema,
} from '@moumantai/protocol/generated/moumantai/v1'
import type { ServerMessage } from '@moumantai/protocol/generated/moumantai/v1'
import {
  bootTestHost,
  buildFixtureArtifact,
  fixtureAppDir,
  tempHome,
  turnEndingOf,
  type TestHost,
} from '@moumantai/test-support'
import * as AppRow from '@moumantai/runtime/app'
import type { AppInstall, AppRowConfig } from '@moumantai/runtime'

/** Which `ServerMessage` case a frame carried. */
export type Frame = ServerMessage['payload']['case']

/** One decoded server frame plus the case name, for readable assertions. */
export interface Received {
  case: Frame
  msg: ServerMessage
}

/** What {@link connect} returns. */
export interface Client {
  ws: WebSocket
  /** Every `ServerMessage` received, in arrival order. */
  received: Received[]
  /**
   * Every `BinaryFrameType` envelope received, in arrival order — TTS audio.
   *
   * Kept apart from {@link Client.received} because it is not a
   * `ServerMessage`: decoding one as an envelope is what every shipped client
   * avoids by branching on the first byte, and doing it here would throw
   * inside the socket's message listener.
   */
  binary: Uint8Array[]
  /** The case names received so far, in order. */
  order(): Frame[]
  /** Send one client message. */
  send(init: MessageInitShape<typeof ClientMessageSchema>): void
  /** Resolve once a frame satisfying `match` has arrived (or has already). */
  wait(match: (r: Received) => boolean, label?: string, timeoutMs?: number): Promise<Received>
  /** Resolve once the socket closes; yields the close code. */
  closed: Promise<number>
  /** The close code, once the socket has closed. */
  closeCode(): number | undefined
  close(): void
}

/** How long a transport assertion waits before failing. */
const WAIT_MS = 15_000

/** Encode one client message. */
export function clientBytes(init: MessageInitShape<typeof ClientMessageSchema>): Uint8Array {
  return toBinary(ClientMessageSchema, create(ClientMessageSchema, init))
}

/** A `ClientHello` for one device, phone-shaped unless told otherwise. */
export function hello(
  deviceId: string,
  over: MessageInitShape<typeof ClientHelloSchema> = {},
): MessageInitShape<typeof ClientMessageSchema> {
  // `ClientHello.device_profile` is a nested message, and protobuf-es wants a
  // created one rather than an init literal — the same `create(...)` the PWA
  // transport does at its own hello.
  const init: MessageInitShape<typeof ClientHelloSchema> = {
    deviceClass: DeviceClass.PHONE,
    deviceId,
    deviceProfile: create(DeviceProfileSchema, {
      width: 390,
      height: 844,
      shape: DeviceShape.RECT,
    }),
    ...over,
  }
  return { payload: { case: 'hello', value: create(ClientHelloSchema, init) } }
}

/** A watch-shaped `ClientHello` — width 192, so the COMPACT variant is selected. */
export function watchHello(deviceId: string): MessageInitShape<typeof ClientMessageSchema> {
  return hello(deviceId, {
    deviceClass: DeviceClass.WATCH,
    deviceProfile: create(DeviceProfileSchema, {
      width: 192,
      height: 192,
      shape: DeviceShape.ROUND,
    }),
  })
}

/**
 * Open a socket to the host's device port and start collecting frames.
 *
 * The path is `/` because that is what every shipped client connects to: the
 * PWA and the ESP32 transport are handed a bare `ws://host:port` URL.
 *
 * @param port - the host's device port.
 * @param first - the hello to send on open, or `undefined` to send nothing.
 * @returns the client handle.
 */
export async function connect(
  port: number,
  first?: MessageInitShape<typeof ClientMessageSchema>,
): Promise<Client> {
  const ws = new WebSocket(`ws://127.0.0.1:${String(port)}/`)
  const received: Received[] = []
  const binary: Uint8Array[] = []
  const waiters: Array<{ match: (r: Received) => boolean; resolve: (r: Received) => void }> = []
  let code: number | undefined

  const closed = new Promise<number>((resolve) => {
    ws.once('close', (closeCode: number) => {
      code = closeCode
      resolve(closeCode)
    })
  })

  ws.on('message', (data: Buffer) => {
    // Same disambiguation every shipped client makes: a `ServerMessage` starts
    // with a protobuf tag (0x0A at the lowest), a binary envelope with its
    // frame type (1 or 2).
    const first = data.length > 0 ? data[0] : -1
    if (first === BinaryFrameType.AUDIO || first === BinaryFrameType.IMAGE) {
      binary.push(new Uint8Array(data))
      return
    }
    const msg = fromBinary(ServerMessageSchema, new Uint8Array(data))
    const entry: Received = { case: msg.payload.case, msg }
    received.push(entry)
    for (const waiter of waiters.splice(0).reverse()) {
      if (waiter.match(entry)) waiter.resolve(entry)
      else waiters.push(waiter)
    }
  })

  await new Promise<void>((resolve, reject) => {
    ws.once('open', resolve)
    ws.once('error', reject)
  })
  const client: Client = {
    ws,
    received,
    binary,
    order: () => received.map((r) => r.case),
    send: (init) => ws.send(clientBytes(init)),
    closed,
    closeCode: () => code,
    close: () => ws.close(),
    async wait(match, label = 'frame', timeoutMs = WAIT_MS) {
      const already = received.find(match)
      if (already !== undefined) return already
      return await new Promise<Received>((resolve, reject) => {
        const timer = setTimeout(() => {
          reject(
            new Error(
              `timed out after ${String(timeoutMs)}ms waiting for ${label}; saw [${received.map((r) => String(r.case)).join(', ')}]`,
            ),
          )
        }, timeoutMs)
        waiters.push({
          match,
          resolve: (r) => {
            clearTimeout(timer)
            resolve(r)
          },
        })
      })
    },
  }
  if (first !== undefined) client.send(first)
  return client
}

/** Whether the turn that ran `requestId` on `scope`'s live agent has completed. */
export function completed(host: TestHost, requestId: string, scope = 'home'): boolean {
  const session = host.ctx.mmtAppAgents.peek(scope)?.agent.session
  return turnEndingOf(session, requestId) === 'completed'
}

/**
 * The object in a service's prototype chain that defines `method` — what a
 * spy must replace for every holder of the service to see it. (The host loads
 * its rows natively; importing the class here would be vitest's own copy.)
 */
export function ownerOf<T extends object>(service: T, method: string): T {
  let owner: object = service
  while (!Object.hasOwn(owner, method)) owner = Object.getPrototypeOf(owner) as object
  return owner as T
}

/** Delay one plane method by `ms` whenever `when` matches its arguments. */
export function slowDown<T extends object>(
  service: T,
  method: string,
  ms: number,
  when: (...args: never[]) => boolean = () => true,
): void {
  const owner = ownerOf(service, method) as Record<string, (...args: unknown[]) => unknown>
  const original = owner[method]!
  vi.spyOn(owner, method as never).mockImplementation(async function (
    this: unknown,
    ...args: unknown[]
  ) {
    if ((when as (...a: unknown[]) => boolean)(...args)) {
      await new Promise<void>((resolve) => setTimeout(resolve, ms))
    }
    return await original.apply(this, args)
  } as never)
}

/** Wait for a frame of one case. */
export function ofCase(name: Frame): (r: Received) => boolean {
  return (r) => r.case === name
}

/** The `ErrorMessage` frames a device received, as their payloads. */
export function errorsOf(client: Client) {
  return client.received.flatMap((r) =>
    r.msg.payload.case === 'error' ? [r.msg.payload.value] : [],
  )
}

/** One PNG chunk: 4-byte length, ASCII type, data, then the type+data CRC32. */
function pngChunk(type: string, data: Buffer): Buffer {
  const typeBuf = Buffer.from(type, 'ascii')
  const length = Buffer.alloc(4)
  length.writeUInt32BE(data.length, 0)
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(zlib.crc32(Buffer.concat([typeBuf, data])) >>> 0, 0)
  return Buffer.concat([length, typeBuf, data, crc])
}

/**
 * A genuinely valid, `sharp`-decodable 8-bit RGB PNG of random pixels.
 *
 * `@moumantai/dsh-attachment-local` decodes every image through `sharp` before
 * admitting it, so a test image has to be a real one (several widely
 * copy-pasted "smallest PNG" byte strings have a truncated zlib stream that
 * `sharp` refuses with `vipspng: libpng read error`). The pixel data is stored
 * uncompressed, so the file is a predictable ~3 x `width` x `height` bytes.
 */
export function rgbPng(width: number, height: number): Buffer {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8 // bit depth
  ihdr[9] = 2 // color type: RGB
  const rows: Buffer[] = []
  for (let y = 0; y < height; y += 1) rows.push(Buffer.from([0]), randomBytes(width * 3))
  const idat = zlib.deflateSync(Buffer.concat(rows), { level: 0 })
  return Buffer.concat([
    signature,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0)),
  ])
}

/** The app id the transport fixture installs. */
export const APP_ID = 'test-app'

/** The component id of the button the transport fixture adds. */
export const ADD_BUTTON = 'add_btn'

/** The component id of the phone/panel-only text input (dropped on GLASS). */
export const NOTE_INPUT = 'note_input'

const temps: string[] = []

/** Remove every temp fixture copy this module made. */
export function cleanupFixtures(): void {
  for (const dir of temps.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
}

/**
 * A copy of the fixture app whose first face carries a real tappable button.
 *
 * The shipped fixture has no `Action` anywhere, so a tap by COMPONENT id — the
 * identity every client is moving to — has nothing to resolve against. The copy
 * adds one button wired to `add_note`, which is what lets the suite prove both
 * halves of T5.7: a component id resolves, and a bare tool name still does.
 */
export function tappableFixture(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mmt-transport-app-'))
  temps.push(dir)
  fs.cpSync(fixtureAppDir, dir, { recursive: true })
  const faceFile = path.join(dir, 'faces', 'notes-list.ts')
  const source = fs.readFileSync(faceFile, 'utf8')
  const withImport = source.replace(
    "import { scaffold, column, text, pathRef } from '@moumantai/app/ui'",
    "import { scaffold, column, text, button, textField, pathRef } from '@moumantai/app/ui'",
  )
  const withButton = withImport
    .replace(
      "column('content', ['count_label'])",
      `column('content', ['count_label', '${ADD_BUTTON}', '${NOTE_INPUT}'])`,
    )
    .replace(
      "text('count_label', pathRef('/total')),",
      `text('count_label', pathRef('/total')),
    button('${ADD_BUTTON}', 'Add note', { action: { tool: 'add_note', args: { content: 'from a tap' } } }),
    textField('${NOTE_INPUT}', { label: 'Quick note' }),`,
    )
  if (withButton === source) throw new Error('fixture edit did not apply; the face changed shape')
  fs.writeFileSync(faceFile, withButton, 'utf8')
  return dir
}

/** A directory record for the transport fixture, so it appears in the catalog. */
function installRecord(packageDir: string, artifactHash: string, artifact: string): AppInstall {
  return {
    appId: APP_ID,
    packageName: '@moumantai-apps/test-app',
    packageDir,
    version: '0.1.0',
    displayName: 'Test App',
    description: 'Synthetic app for framework tests.',
    icon: 'science',
    color: '#607D8B',
    sourceKind: 'local',
    source: packageDir,
    artifact,
    artifactHash,
    manifestDigest: 'b'.repeat(64),
    dbSchemaHash: '',
    sdk: '^0.2.0',
    requestedCapabilities: [],
    grantedCapabilities: [],
    presetCapabilities: [],
    settingsVersion: 1,
    state: 'active',
    installedAt: 1,
    updatedAt: 1,
  }
}

function rowConfig(packageDir: string, artifactHash: string, artifact: string): AppRowConfig {
  return {
    appId: APP_ID,
    package: '@moumantai-apps/test-app',
    packageDir,
    artifact,
    artifactHash,
    dbSchemaHash: '',
    displayName: 'Test App',
    description: 'Synthetic app for framework tests.',
    icon: 'science',
    color: '#607D8B',
    grants: [],
    settingsVersion: 1,
    sdk: '^0.2.0',
  }
}

/** What {@link bootWithApp} returns. */
export interface HostWithApp {
  host: TestHost
  /** The package directory the row points at. */
  packageDir: string
}

/** What {@link bootWithApp} accepts. */
export interface BootWithAppOptions {
  /** Gate the socket on the device allowlist. */
  pairingRequired?: boolean
  /** Reply the mock LLM serves once its script queue is empty. */
  reply?: string
  /**
   * Hold every mock turn open this long. This is the only way to get a turn
   * that is genuinely IN FLIGHT: with a synchronous model the turn is over
   * before a tap is even decoded, so "queued behind the running turn" and "ran
   * immediately" are indistinguishable.
   */
  llmDelayMs?: number
  /** `mmt-ui-actions` row config — the FIFO depth and how long a tap waits. */
  uiActions?: { queueDepth?: number; maxWaitMs?: number }
  /** More `mmt-device-server` row config (a short `handshakeTimeoutMs`, say). */
  deviceServer?: Record<string, unknown>
  /** An existing `$DSH_HOME`, to boot the same host again after a restart. */
  home?: string
  /** Keep `home` on disk at dispose — the first boot of a restart test. */
  keepHome?: boolean
}

/**
 * Boot the composed profile with the transport fixture installed.
 *
 * The app row and the directory record are written directly rather than through
 * `mmtInstaller.install` — the installer spawns `dsh plugin add`, which is a
 * network install of an unpublished package and not something a transport test
 * should depend on. Everything the shell reads (catalog record, row, data plane,
 * faces, tools) is the real thing.
 *
 * @param options - see {@link BootWithAppOptions}.
 * @returns the booted host and the fixture's package dir.
 */
export async function bootWithApp(options: BootWithAppOptions = {}): Promise<HostWithApp> {
  const home = options.home ?? tempHome()
  const reply = options.reply ?? 'mock reply'
  const host = await bootTestHost({
    home,
    reply,
    ...(options.keepHome === true ? { keepHome: true } : {}),
    // A patch REPLACES the row's config block, so each one carries the whole
    // block it owns rather than a delta.
    patch: [
      {
        id: 'mmt-device-server',
        config: { pairingRequired: options.pairingRequired === true, ...options.deviceServer },
      },
      ...(options.llmDelayMs === undefined
        ? []
        : [
            {
              id: 'mmt-test-llm',
              config: { provider: 'mock', reply, delayMs: options.llmDelayMs },
            },
          ]),
      ...(options.uiActions === undefined
        ? []
        : [{ id: 'mmt-ui-actions', config: { ...options.uiActions } }]),
    ],
  })
  const packageDir = tappableFixture()
  host.ctx.mmtDatabases.create(APP_ID, path.join(packageDir, 'drizzle'))
  const artifact = await buildFixtureArtifact(host.home, packageDir)
  await host.ctx.mmtDirectory.put(installRecord(packageDir, artifact.artifactHash, artifact.url))
  await host.ctx.plugin(AppRow, rowConfig(packageDir, artifact.artifactHash, artifact.url))
  return { host, packageDir }
}

/** Boot with no app installed — for the pairing and teardown cases. */
export async function bootBare(options: { pairingRequired?: boolean } = {}): Promise<TestHost> {
  return await bootTestHost({
    patch: [
      { id: 'mmt-device-server', config: { pairingRequired: options.pairingRequired === true } },
    ],
  })
}
