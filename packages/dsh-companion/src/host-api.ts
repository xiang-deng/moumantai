/**
 * `mmt-companion-api` — carrier-neutral authenticated Host RPC + live SSE
 * event bridge for DSH Desktop and DSH Web (`ctx.connection`).
 *
 * Exposes `moumantai/*` unary RPC endpoints on `/api` via
 * `ctx.connection.rpc.intercept('/api', ...)` and a live Server-Sent Events
 * stream at `/api/moumantai/events` via `ctx.connection.fetch.register(...)`.
 *
 * Works identically over `dsh web` HTTP (cookie-authenticated) and Electron
 * DSH Desktop IPC with zero extra auth code or port management.
 */
import crypto from 'node:crypto'
import path from 'node:path'
import { toJson } from '@bufbuild/protobuf'
import type { Context } from '@deepseek-ai/cordis'
import type { ConnectionRpcHandlerResult } from '@deepseek-ai/dsh-client-connection'
import { resolveDshHome } from '@deepseek-ai/dsh-home-paths'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { appIdToScope } from '@moumantai/protocol'
import {
  ComponentDefSchema,
  DeviceClass,
  SizeClass,
} from '@moumantai/protocol/generated/moumantai/v1'
import {
  HOME_APP_ID,
  HOME_ICON,
  HOME_LABEL,
  MAX_WINDOW_MINUTES,
  deviceCode,
  profileName,
} from '@moumantai/runtime'
import type {} from '@moumantai/dsh'
import type {} from '@moumantai/device-server'
import { detectDeviceAddresses } from './network.ts'
import type {
  CompanionAppSummary,
  CompanionChatSnapshot,
  CompanionDeviceRecord,
  CompanionEvent,
  CompanionFaceMeta,
  CompanionRegistrySearchResult,
  CompanionResolvedFace,
  CompanionStatus,
  CompanionTapResponse,
  JsonComponentDef,
  ViewportSize,
} from './types.ts'

export const name = 'mmt-companion-api'

export const inject = [
  'connection',
  'mmtDirectory',
  'mmtInstaller',
  'mmtRegistry',
  'mmtActivator',
  'mmtFaces',
  'mmtDevices',
  'mmtDeviceServer',
  'mmtAppAgents',
  'mmtChat',
  'mmtUiActions',
]

const DESKTOP_DEVICE_ID = 'dsh-desktop'
const SSE_HEARTBEAT_MS = 20_000

function ok(value: unknown): ConnectionRpcHandlerResult {
  return { ok: true, value }
}

function fail(code: string, message: string): ConnectionRpcHandlerResult {
  return { ok: false, error: { code, message, details: {} } }
}

function asObject(payload: unknown): Record<string, unknown> {
  return typeof payload === 'object' && payload !== null && !Array.isArray(payload)
    ? (payload as Record<string, unknown>)
    : {}
}

function reqStr(obj: Record<string, unknown>, key: string): string {
  const val = obj[key]
  if (typeof val !== 'string' || val.trim() === '') {
    throw new Error(`missing required string field "${key}"`)
  }
  return val.trim()
}

function optStr(obj: Record<string, unknown>, key: string): string | undefined {
  const val = obj[key]
  return typeof val === 'string' && val.trim() !== '' ? val.trim() : undefined
}

function optBool(obj: Record<string, unknown>, key: string): boolean | undefined {
  const val = obj[key]
  return typeof val === 'boolean' ? val : undefined
}

function optNum(obj: Record<string, unknown>, key: string): number | undefined {
  const val = obj[key]
  return typeof val === 'number' && Number.isFinite(val) ? val : undefined
}

function sizeEnum(size: ViewportSize): SizeClass {
  return size === 'compact' ? SizeClass.COMPACT : SizeClass.EXPANDED
}

function scopeForApp(appId: string): string {
  return appId === HOME_APP_ID ? HOME_APP_ID : appIdToScope(appId)
}

async function listAppSummaries(ctx: Context): Promise<CompanionAppSummary[]> {
  const installs = ctx.mmtDirectory.list()
  const items = await Promise.all(
    installs.map(async (install): Promise<CompanionAppSummary> => {
      const readiness = await ctx.mmtDirectory.readiness(install.appId)
      const faces: CompanionFaceMeta[] = ctx.mmtFaces
        .list(install.appId)
        .map((f) => ({ id: f.id, label: f.label, position: f.position }))
        .sort((a, b) => a.position - b.position)
      return {
        appId: install.appId,
        displayName: install.displayName,
        description: install.description,
        icon: install.icon,
        color: install.color,
        state: install.state,
        readiness: readiness.state,
        missingSecrets: readiness.missing,
        requestedCapabilities: install.requestedCapabilities,
        grantedCapabilities: ctx.mmtDirectory.grants(install.appId),
        sourceKind: install.sourceKind,
        packageDir: install.packageDir,
        warm: ctx.mmtActivator.peek(install.appId) !== undefined,
        faces,
      }
    }),
  )
  return items
}

async function resolveAppFace(
  ctx: Context,
  appId: string,
  requestedFaceId: string | undefined,
  size: ViewportSize,
): Promise<CompanionResolvedFace> {
  const isHome = appId === HOME_APP_ID
  const lease = isHome ? undefined : await ctx.mmtActivator.lease(appId, 'view')
  try {
    const faceDefs = (isHome ? ctx.mmtFaces.list(HOME_APP_ID) : lease!.app.faceRegistry.list())
      .map((f) => ({ id: f.id, label: f.label, position: f.position }))
      .sort((a, b) => a.position - b.position)

    if (faceDefs.length === 0) {
      throw new Error(`app "${appId}" declares no faces`)
    }
    const target = requestedFaceId
      ? (faceDefs.find((f) => f.id === requestedFaceId) ?? faceDefs[0]!)
      : faceDefs[0]!

    const resolved = await ctx.mmtFaces.resolved(appId, target.id, DESKTOP_DEVICE_ID)
    const protoComponents = ctx.mmtFaces.componentsFor(appId, target.id, sizeEnum(size))
    const components: JsonComponentDef[] = protoComponents.map(
      (c) => toJson(ComponentDefSchema, c, { enumAsInteger: false }) as JsonComponentDef,
    )

    return {
      appId,
      faceId: target.id,
      label: target.label,
      position: target.position,
      size,
      components,
      data: resolved?.data ?? {},
      params: resolved?.params ?? {},
      faces: faceDefs,
      appBuild: ctx.mmtActivator.generationOf(appId),
    }
  } finally {
    lease?.release()
  }
}

async function getChatSnapshot(ctx: Context, appId: string): Promise<CompanionChatSnapshot> {
  const scope = scopeForApp(appId)
  await ctx.mmtAppAgents.ensureBound(scope)
  const snap = ctx.mmtChat.snapshot(scope)
  return {
    scope,
    conversationId: ctx.mmtAppAgents.conversationOf(scope),
    turnStatus: snap.payload.turnStatus,
    messages: snap.payload.messages.map((m) => ({
      id: m.id,
      seq: m.seq,
      role: m.role,
      text: m.text,
      time: m.time,
      originDeviceId: m.originDeviceId,
      status:
        m.failure !== undefined
          ? m.failure.status
          : m.outcome !== undefined
            ? m.outcome === 'success'
              ? 'completed'
              : 'failed'
            : undefined,
      failureReason: m.failure?.reason,
    })),
  }
}

export function deviceClassLabel(code: DeviceClass | number | undefined): string | undefined {
  switch (code) {
    case DeviceClass.PHONE:
      return 'phone'
    case DeviceClass.WATCH:
      return 'watch'
    case DeviceClass.GLASS:
      return 'glass'
    case DeviceClass.IOT_SMALL:
      return 'iot'
    case DeviceClass.HMI_PANEL:
      return 'hmi-panel'
    default:
      return undefined
  }
}

function listDevices(ctx: Context): CompanionDeviceRecord[] {
  const live = new Set(ctx.mmtDeviceServer.connectedDevices)
  return ctx.mmtDevices.list().map((row) => ({
    deviceId: row.deviceId,
    code: deviceCode(row.deviceId),
    label: row.label,
    state: row.state,
    paired: row.state === 'approved',
    deviceClass: deviceClassLabel(row.cachedProfile?.deviceClass),
    sizeClass:
      row.cachedProfile !== undefined
        ? row.cachedProfile.deviceClass === DeviceClass.GLASS || row.cachedProfile.width <= 240
          ? 'compact'
          : 'expanded'
        : undefined,
    lastSeenAt: new Date(row.lastSeenAt).toISOString(),
    connected: live.has(row.deviceId),
  }))
}

function buildStatus(ctx: Context): CompanionStatus {
  const host = ctx.mmtDeviceServer.host
  const port = ctx.mmtDeviceServer.port
  const until = ctx.mmtDevices.windowUntil()
  return {
    profile: profileName(ctx) ?? '',
    dshHome: resolveDshHome(undefined, process.env),
    deviceHost: host,
    devicePort: port,
    pairingRequired: ctx.mmtDeviceServer.pairingRequired,
    pairingWindowUntil: until ? until.toISOString() : null,
    connectedDevices: ctx.mmtDeviceServer.connectedDevices.length,
    installedApps: ctx.mmtDirectory.list().length,
    addresses: detectDeviceAddresses(host, port),
  }
}

export function apply(ctx: Context): void {
  const subscribers = new Set<(event: CompanionEvent) => void>()
  const broadcast = (event: Omit<CompanionEvent, 'at'>): void => {
    const full: CompanionEvent = { ...event, at: Date.now() }
    for (const send of subscribers) send(full)
  }

  // Forward live runtime events to all connected DSH Desktop/Web companion panes.
  ctx.effect(() => {
    const offs: Array<() => void> = [
      ctx.on('moumantai/catalog/changed', () => broadcast({ kind: 'catalog' })),
      ctx.on('moumantai/app/updated', ({ appId }) => broadcast({ kind: 'face', appId })),
      ctx.on('moumantai/app/removed', ({ appId }) => broadcast({ kind: 'catalog', appId })),
      ctx.on('moumantai/face/updated', ({ appId, faceId }) =>
        broadcast({ kind: 'face', appId, faceId }),
      ),
      ctx.on('moumantai/tool/executed', ({ appId }) => broadcast({ kind: 'face', appId })),
      ctx.on('moumantai/device/connected', () => broadcast({ kind: 'devices' })),
      ctx.on('moumantai/device/disconnected', () => broadcast({ kind: 'devices' })),
      ctx.on('moumantai/device/pending', () => broadcast({ kind: 'devices' })),
      ctx.mmtChat.onPublish((scope) => broadcast({ kind: 'chat', scope })),
    ]
    return () => {
      for (const off of offs) off()
    }
  }, 'mmt-companion:event-listeners')

  // 1. Authenticated JSON RPC route at `POST /api/moumantai/rpc`.
  // Uses `ctx.connection.fetch.register` so it rides `createSharedFetchHandler('/api')`
  // identically in both `dsh web` (cookie-authenticated) and Electron DSH Desktop IPC.
  ctx.effect(() => {
    const dispatch = async (
      endpoint: string,
      payload: unknown,
      signal: AbortSignal,
    ): Promise<ConnectionRpcHandlerResult> => {
      signal.throwIfAborted()
      const body = asObject(payload)
      try {
        switch (endpoint) {
          case 'moumantai/status':
            return ok(buildStatus(ctx))

          case 'moumantai/apps/list':
            return ok({
              home: { appId: HOME_APP_ID, label: HOME_LABEL, icon: HOME_ICON },
              apps: await listAppSummaries(ctx),
            })

          case 'moumantai/apps/face': {
            const appId = reqStr(body, 'appId')
            const faceId = optStr(body, 'faceId')
            const size: ViewportSize = body['size'] === 'compact' ? 'compact' : 'expanded'
            return ok(await resolveAppFace(ctx, appId, faceId, size))
          }

          case 'moumantai/apps/tap': {
            const appId = reqStr(body, 'appId')
            const faceId = reqStr(body, 'faceId')
            const actionId = reqStr(body, 'actionId')
            const inputs = asObject(body['inputs'])
            const result = await ctx.mmtUiActions.invoke({
              deviceId: DESKTOP_DEVICE_ID,
              appId,
              faceId,
              actionId,
              inputs,
              clientCommandId: `dsh-tap-${crypto.randomUUID()}`,
              signal,
            })
            const wire: CompanionTapResponse =
              result.status === 'ok'
                ? { status: 'ok' }
                : result.status === 'missing_inputs'
                  ? {
                      status: 'missing_inputs',
                      fields: result.fields,
                      jsonSchema: result.jsonSchema,
                    }
                  : result.status === 'error'
                    ? { status: 'error', error: result.message }
                    : { status: result.status }
            broadcast({ kind: 'face', appId, faceId })
            return ok(wire)
          }

          case 'moumantai/apps/chat/snapshot': {
            const appId = optStr(body, 'appId') ?? HOME_APP_ID
            return ok(await getChatSnapshot(ctx, appId))
          }

          case 'moumantai/apps/chat/send': {
            const appId = optStr(body, 'appId') ?? HOME_APP_ID
            const text = reqStr(body, 'text')
            const scope = scopeForApp(appId)
            const handle = await ctx.mmtAppAgents.getOrResume(scope)
            const requestId = `dsh-msg-${crypto.randomUUID()}`
            handle.agent.followup(
              createUserMessage({
                content: [{ type: 'text', text }],
                source: {
                  kind: 'moumantai',
                  channel: 'chat',
                  requestId,
                  deviceId: DESKTOP_DEVICE_ID,
                },
              }),
            )
            ctx.mmtUiActions.clearEscalation(scope)
            broadcast({ kind: 'chat', scope })
            return ok({ accepted: true, requestId, scope })
          }

          case 'moumantai/apps/chat/reset': {
            const appId = optStr(body, 'appId') ?? HOME_APP_ID
            const scope = scopeForApp(appId)
            await ctx.mmtAppAgents.reset(scope)
            broadcast({ kind: 'chat', scope })
            return ok(await getChatSnapshot(ctx, appId))
          }

          case 'moumantai/apps/install': {
            const src = reqStr(body, 'src')
            const isLink = optBool(body, 'link') === true
            const resolvedSrc = isLink ? path.resolve(src) : src
            const approve = optBool(body, 'approve')
            const installed = await ctx.mmtInstaller.install(
              resolvedSrc,
              approve === undefined ? {} : { approve },
            )
            broadcast({ kind: 'catalog', appId: installed.appId })
            return ok({ appId: installed.appId, warnings: installed.warnings })
          }

          case 'moumantai/apps/update': {
            const appId = reqStr(body, 'appId')
            const updated = await ctx.mmtInstaller.update(appId)
            broadcast({ kind: 'face', appId: updated.appId })
            return ok({ appId: updated.appId, warnings: updated.warnings })
          }

          case 'moumantai/apps/remove': {
            const appId = reqStr(body, 'appId')
            const keepData = optBool(body, 'keepData') ?? false
            await ctx.mmtInstaller.uninstall(appId, { keepData })
            broadcast({ kind: 'catalog', appId })
            return ok({ removed: true, appId })
          }

          case 'moumantai/apps/approve': {
            const appId = reqStr(body, 'appId')
            const granted = await ctx.mmtInstaller.approve(appId)
            const rec = ctx.mmtDirectory.get(appId)
            broadcast({ kind: 'catalog', appId })
            return ok({ appId, state: rec?.state ?? 'active', granted })
          }

          case 'moumantai/apps/set-secret': {
            const appId = reqStr(body, 'appId')
            const secret = reqStr(body, 'secret')
            const value = reqStr(body, 'value')
            const readiness = await ctx.mmtDirectory.setSecret(appId, secret, value)
            broadcast({ kind: 'catalog', appId })
            return ok(readiness)
          }

          case 'moumantai/registry/search': {
            const query = optStr(body, 'query') ?? ''
            const res = await ctx.mmtRegistry.search(query)
            const installedIds = new Set(ctx.mmtDirectory.list().map((a) => a.appId))
            const out: CompanionRegistrySearchResult = {
              results: res.results.map((hit) => ({
                id: hit.entry.id,
                version: hit.entry.version,
                description: hit.entry.description,
                registry: hit.registry,
                capabilities: hit.entry.capabilities ?? [],
                installed: installedIds.has(hit.entry.id),
              })),
              failures: res.failures.map((f) => ({ registry: f.registry, reason: f.message })),
            }
            return ok(out)
          }

          case 'moumantai/devices/list':
            return ok({
              pairingRequired: ctx.mmtDeviceServer.pairingRequired,
              pairingWindowUntil: ctx.mmtDevices.windowUntil()?.toISOString() ?? null,
              devices: listDevices(ctx),
            })

          case 'moumantai/devices/pair': {
            const close = optBool(body, 'close') === true
            if (close) {
              await ctx.mmtDevices.closeWindow()
              broadcast({ kind: 'pairing' })
              return ok({ pairingWindowUntil: null })
            }
            const minutes = Math.min(
              MAX_WINDOW_MINUTES,
              Math.max(1, Math.round(optNum(body, 'minutes') ?? 5)),
            )
            const until = await ctx.mmtDevices.openWindow(minutes)
            broadcast({ kind: 'pairing' })
            return ok({ pairingWindowUntil: until?.toISOString() ?? null })
          }

          case 'moumantai/devices/approve': {
            const idOrCode = reqStr(body, 'idOrCode')
            const label = optStr(body, 'label')
            const approved = await ctx.mmtDevices.approve(idOrCode, label)
            broadcast({ kind: 'devices' })
            return ok({ deviceId: approved.deviceId, code: deviceCode(approved.deviceId) })
          }

          case 'moumantai/devices/revoke': {
            const idOrCode = reqStr(body, 'idOrCode')
            const revoked = await ctx.mmtDevices.revoke(idOrCode)
            broadcast({ kind: 'devices' })
            return ok({ deviceId: revoked.deviceId })
          }

          default:
            return fail('moumantai/not-found', `unknown endpoint "${endpoint}"`)
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err)
        const code =
          typeof err === 'object' && err !== null && 'code' in err && typeof err.code === 'string'
            ? err.code
            : 'moumantai/error'
        return fail(code, message)
      }
    }

    const dispose = ctx.connection.fetch.register({
      path: '/api/moumantai/rpc',
      methods: ['POST'],
      requestBody: 'buffered',
      async fetch(request: Request): Promise<Response> {
        let parsed: unknown
        try {
          parsed = await request.json()
        } catch {
          return Response.json(fail('moumantai/bad-request', 'invalid JSON body'), { status: 400 })
        }
        const rec = asObject(parsed)
        const endpoint = typeof rec['endpoint'] === 'string' ? rec['endpoint'] : ''
        const result = await dispatch(endpoint, rec['payload'], request.signal)
        return Response.json(result)
      },
    })
    return () => {
      void dispose()
    }
  }, 'mmt-companion:rpc')

  // 2. Authenticated SSE stream at `GET /api/moumantai/events` for live UI sync.
  ctx.effect(() => {
    const dispose = ctx.connection.fetch.register({
      path: '/api/moumantai/events',
      methods: ['GET'],
      requestBody: 'buffered',
      async fetch(request: Request): Promise<Response> {
        const encoder = new TextEncoder()
        let cleanup: (() => void) | undefined
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            const write = (chunk: string): void => {
              try {
                controller.enqueue(encoder.encode(chunk))
              } catch {
                cleanup?.()
              }
            }
            const sendEvent = (event: CompanionEvent): void => {
              write(`data: ${JSON.stringify(event)}\n\n`)
            }
            subscribers.add(sendEvent)
            write(`event: ready\ndata: ${JSON.stringify({ at: Date.now() })}\n\n`)

            const timer = setInterval(() => write(': keepalive\n\n'), SSE_HEARTBEAT_MS)
            const onAbort = (): void => {
              cleanup?.()
              try {
                controller.close()
              } catch {
                /* already closed */
              }
            }
            cleanup = () => {
              clearInterval(timer)
              subscribers.delete(sendEvent)
              request.signal.removeEventListener('abort', onAbort)
            }
            request.signal.addEventListener('abort', onAbort, { once: true })
          },
          cancel() {
            cleanup?.()
          },
        })

        return new Response(stream, {
          status: 200,
          headers: {
            'content-type': 'text/event-stream; charset=utf-8',
            'cache-control': 'no-cache, no-transform',
            connection: 'keep-alive',
          },
        })
      },
    })
    return () => dispose()
  }, 'mmt-companion:events-sse')
}
