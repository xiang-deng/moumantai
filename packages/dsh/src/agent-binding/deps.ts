/**
 * The mini-app-plane members the agent plane calls, named once.
 *
 * The agent plane may reach into `@moumantai/runtime` (plan §1.4) but not the
 * other way round, and it reaches through a handful of members only. Naming
 * them here keeps the call sites honest about what the seam actually is.
 *
 * The context bag is deliberately NOT one of them: `ActiveApp.setContext` is
 * the runtime's own writer, and a second read-modify-write here is exactly how
 * the live `app.context` and its stored row drift apart. Delegation is not one
 * either — `DelegationRuntime` publishes itself to `mmtAgentBinding` from its
 * own `ctx.effect`, so what used to be an untracked `ctx.get` back-edge is now
 * a tracked registration going the other way.
 */
import type { ActiveApp } from '@moumantai/runtime'
import type { HttpClient } from '@moumantai/app'

// ---------------------------------------------------------------------------
// Capability facades
// ---------------------------------------------------------------------------

/**
 * The I/O surface an app tool may reach.
 *
 * Every facade is present and refuses when the app was not granted it — an
 * absent one would surface as `undefined is not a function` deep inside a
 * resolver, where a `CAPABILITY_DENIED` naming the capability is what the
 * author actually needs to read.
 */
interface CapabilityFacades {
  http: HttpClient
  cacheAsset: (url: string) => Promise<string>
  secrets: { get(name: string): string }
}

/** The app's own facades, as its data plane built them from its grants. */
export function capabilityFacades(app: ActiveApp): CapabilityFacades {
  const { http, cacheAsset, secrets } = app.capabilities
  return { http, cacheAsset, secrets }
}
