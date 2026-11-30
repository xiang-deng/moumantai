/**
 * `mmt-agent-realm` — boots Moumantai's mini-app agent & session plane inside
 * a **dedicated child Cordis `Context`** with its own private `Events` bus.
 *
 * Why a child `Context` instead of `cordis:group` `isolate`:
 *   Cordis `isolate` isolates service lookups, NOT the shared `Events` bus.
 *   When Moumantai composes inside DSH Desktop / Web (`dsh-base`), global DSH
 *   listeners such as `dsh-session-checkpoint-policy`, `dsh-session-title`,
 *   `dsh-session-persistence-jsonl`, and `dsh-compaction-basic` listen on the
 *   shared event bus (`agent/pre-step`, `session/event`, `tools/execute`) and
 *   assume every session lives in their own `sessions` store.
 *
 *   Running Moumantai's agent plane in its own `Context` (booted via
 *   `@deepseek-ai/dsh-app-boot`'s `boot()`) gives both sides 100% event and
 *   session isolation while seamlessly sharing the outer host's `llm`,
 *   `agentDefaultModel`, `credentials`, `authorization`, `attachments`,
 *   `storage`, `timer`, and Moumantai's data-plane services.
 */
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Context } from '@deepseek-ai/cordis'
import type { PatchOptions } from '@deepseek-ai/cordis-plugin-include'
import { boot, loadOptionalPatches } from '@deepseek-ai/dsh-app-boot'
import type { AgentPresetRegistry } from '@deepseek-ai/dsh-agent-preset-registry'
import { z } from 'zod'
import type {} from '@moumantai/runtime'
import type {} from '@moumantai/dsh'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Handle to Moumantai's isolated child Cordis agent/session realm. */
    mmtAgentRealm: AgentRealmHandle
    /** Isolated per-app preset registry inside `mmtAgentRealm`. */
    mmtAgentPresets: AgentPresetRegistry
  }
}

export interface AgentRealmHandle {
  readonly ctx: Context
}

export const name = 'mmt-agent-realm'

export const inject = [
  'llm',
  'agentDefaultModel',
  'credentials',
  'authorization',
  'storage',
  'storageDomain',
  'mmtControlStore',
  'mmtDevices',
  'mmtDirectory',
  'mmtBuilds',
  'mmtDatabases',
  'mmtRegistry',
  'mmtActivator',
  'mmtFaces',
  'mmtRefresh',
]

export const Config = z
  .object({
    /** Optional Cordis include patches applied to `agent-realm.cordis.yml`. */
    patches: z.array(z.record(z.string(), z.unknown())).optional(),
  })
  .prefault({})

export type AgentRealmConfig = z.infer<typeof Config>

const PACKAGE_ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)))
const AGENT_REALM_YAML = path.join(PACKAGE_ROOT, 'agent-realm.cordis.yml')

/**
 * Shared outer-host services bridged into the child agent realm.
 * Each is wrapped with {@link bindToRealm} so its internal `this.ctx` remains
 * bound to the outer host context.
 */
const OUTER_TO_INNER_SERVICES = [
  'llm',
  'agentDefaultModel',
  'credentials',
  'authorization',
  'storage',
  'storageDomain',
  'mmtControlStore',
  'mmtDevices',
  'mmtDirectory',
  'mmtBuilds',
  'mmtDatabases',
  'mmtRegistry',
  'mmtActivator',
  'mmtFaces',
  'mmtRefresh',
] as const

/**
 * Moumantai agent-plane services published back onto the outer host context so
 * `mmt-device-server`, `mmt-admin-api`, `mmt-companion-api`, and `mmt-drafts`
 * consume them identically without touching DSH Desktop's own agent services.
 */
const INNER_TO_OUTER_SERVICES = [
  'mmtUiActions',
  'mmtAppAgents',
  'mmtAgentBinding',
  'mmtDelegation',
  'mmtChat',
] as const

/** Typed `emit` events bridged bidirectionally between outer and inner realms. */
const BRIDGED_EMIT_EVENTS = [
  'moumantai/app/activated',
  'moumantai/app/disposing',
  'moumantai/app/updated',
  'moumantai/app/removed',
  'moumantai/catalog/changed',
  'moumantai/face/updated',
  'moumantai/view/changed',
  'moumantai/tool/executed',
  'moumantai/navigate/requested',
  'moumantai/draft/changed',
  'moumantai/draft/todos',
] as const

/**
 * Wrap a Cordis `Service` instance from one `Context` so providing it onto a
 * different `Context` never triggers Cordis's symbol-based `ctx` rebinding.
 * Method calls execute with `this === target`, keeping `target.ctx` anchored
 * to the service's owning realm.
 */
function bindToRealm<T extends object>(target: T): T {
  return new Proxy(target, {
    get(obj, prop) {
      // Hide Cordis internal symbols (`Context.current`, `Service.extend`, etc.)
      // so the receiving Context treats this as a plain value, not a rebindable Service.
      if (typeof prop === 'symbol') return undefined
      const val = Reflect.get(obj, prop, obj)
      return typeof val === 'function' ? val.bind(obj) : val
    },
    set(obj, prop, value) {
      return Reflect.set(obj, prop, value, obj)
    },
  })
}

export async function apply(outerCtx: Context, config: AgentRealmConfig): Promise<void> {
  const realmPatches = loadOptionalPatches('moumantai-agent-realm', AGENT_REALM_YAML) ?? []
  const extraPatches = (config?.patches ?? []) as unknown as PatchOptions[]
  const patches: PatchOptions[] = [...realmPatches, ...extraPatches]

  // Place the empty root config file inside the profile directory so Cordis
  // resolves nested preset plugins (e.g. `mmt-preset-edit`) through the
  // profile's runtime module router (`outerCtx.baseUrl`).
  const profileDir = outerCtx.baseUrl ? fileURLToPath(outerCtx.baseUrl) : PACKAGE_ROOT
  const rootConfigPath = path.join(profileDir, 'moumantai', 'agent-realm.root.yml')
  if (!existsSync(rootConfigPath)) {
    mkdirSync(path.dirname(rootConfigPath), { recursive: true })
    writeFileSync(rootConfigPath, '[]\n', 'utf8')
  }

  const forwardedPayloads = new WeakSet<object>()
  const bridgeDisposers: Array<() => void> = []

  const innerCtx = await boot(
    'moumantai-agent-realm',
    rootConfigPath,
    patches,
    async (realmCtx) => {
      realmCtx.baseUrl = outerCtx.baseUrl
      realmCtx.logger = outerCtx.logger

      // Bridge shared host + Moumantai data-plane services into the isolated realm.
      for (const key of OUTER_TO_INNER_SERVICES) {
        const svc = (outerCtx as unknown as Record<string, unknown>)[key]
        if (svc !== undefined && typeof svc === 'object' && svc !== null) {
          realmCtx.provide(key as never, bindToRealm(svc) as never)
        }
      }

      // Reactively bridge optional `attachments` (present whenever `attachment-local` is active).
      const attachmentsFiber = outerCtx.inject(['attachments'], (aCtx) => {
        realmCtx.provide('attachments' as never, bindToRealm(aCtx.attachments) as never)
        aCtx.effect(
          () => () => {
            realmCtx.provide('attachments' as never, undefined as never)
          },
          'mmt-agent-realm:attachments-bridge',
        )
      })
      bridgeDisposers.push(() => {
        void attachmentsFiber.dispose()
      })

      // Bridge typed `moumantai/*` cross-plane `emit` events bidirectionally.
      for (const eventName of BRIDGED_EMIT_EVENTS) {
        const offOuter = (
          outerCtx as unknown as {
            on(name: string, fn: (payload: unknown) => void): () => void
          }
        ).on(eventName, (payload) => {
          if (typeof payload === 'object' && payload !== null) {
            if (forwardedPayloads.has(payload)) return
            forwardedPayloads.add(payload)
          }
          ;(realmCtx as unknown as { emit(name: string, payload: unknown): void }).emit(
            eventName,
            payload,
          )
        })
        const offInner = (
          realmCtx as unknown as {
            on(name: string, fn: (payload: unknown) => void): () => void
          }
        ).on(eventName, (payload) => {
          if (typeof payload === 'object' && payload !== null) {
            if (forwardedPayloads.has(payload)) return
            forwardedPayloads.add(payload)
          }
          ;(outerCtx as unknown as { emit(name: string, payload: unknown): void }).emit(
            eventName,
            payload,
          )
        })
        bridgeDisposers.push(offOuter, offInner)
      }

      // Bridge awaited `parallel` drain (`moumantai/app/updating`) from outer -> inner.
      const offUpdating = outerCtx.on('moumantai/app/updating', async (payload) => {
        if (forwardedPayloads.has(payload)) return
        forwardedPayloads.add(payload)
        await realmCtx.parallel('moumantai/app/updating', payload)
      })
      bridgeDisposers.push(offUpdating)
    },
    outerCtx.baseUrl,
  )

  // Publish `mmtAgentPresets` inside the realm too so tests mounting `AppRow`
  // directly on `host.agentCtx` resolve it the same way as on `host.ctx`.
  const realmPresets = bindToRealm(innerCtx.agentPresets)
  innerCtx.provide('mmtAgentPresets', realmPresets)

  // Re-publish Moumantai's isolated agent-plane services onto the outer host.
  outerCtx.provide('mmtAgentRealm', { ctx: innerCtx })
  outerCtx.provide('mmtAgentPresets', realmPresets)
  for (const key of INNER_TO_OUTER_SERVICES) {
    const svc = (innerCtx as unknown as Record<string, unknown>)[key]
    if (svc !== undefined && typeof svc === 'object' && svc !== null) {
      outerCtx.provide(key as never, bindToRealm(svc) as never)
    }
  }

  // Tear down event bridges and the isolated child kernel when the host disposes.
  outerCtx.effect(
    () => async () => {
      for (const stop of bridgeDisposers.splice(0)) stop()
      await innerCtx.fiber.dispose()
    },
    'mmt-agent-realm:lifecycle',
  )
}
