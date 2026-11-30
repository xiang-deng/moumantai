/**
 * What an app agent may reach outside its own world.
 *
 * An app agent inherits everything the deployment registered globally — in a
 * `dsh-base` profile that is 27 shell, file and web tools — and a mini app has
 * no business with any of them unless its manifest asked for the capability.
 * `tools.restrict` is the cut, and P7 pinned exactly how it behaves:
 *
 *  - it filters what a scope **inherits** (global + every ancestor layer,
 *    including the preset's) and never what the scope's own layer registered,
 *    which is why the app's tools are registered in `setup(agentCtx)`;
 *  - `allow` may name only inherited tools — an own-layer name throws
 *    `names unknown global tool`;
 *  - `restrict({})` and empty lists are rejected outright;
 *  - successive restrictions **intersect**, so a preset that already narrowed
 *    the surface composes safely with this one and can never widen it;
 *  - names are validated against what the scope inherits **at call time**, so
 *    the preset must be mounted before this runs.
 *
 * The global tool set differs per OS (`pwsh` on Windows, `bash` elsewhere), so
 * the deny list is always derived from the live registry, never from a literal.
 */
import { RUN_CODE_NAME } from '@deepseek-ai/dsh-tools'
import type { ToolRestriction } from '@deepseek-ai/dsh-tools'
import { allowList } from '@moumantai/runtime'

/**
 * The PTC presentation transport is reserved: `restrict` throws outright on it
 * (`cannot name reserved PTC mode presentation transport`).
 *
 * Imported rather than spelled `'run_code'`, because it is DSH's constant: the
 * literal would keep compiling after a rename and would then silently reach
 * `restrict`, which throws — taking every app agent's composition down at once.
 */
const RESERVED: ReadonlySet<string> = new Set([RUN_CODE_NAME])

/**
 * The filter to apply, or `undefined` when there is nothing to restrict.
 *
 * @param inherited - every tool name the scope inherits right now.
 * @param allowed - capability-derived global tool names the app may keep.
 */
export function computeRestriction(
  inherited: readonly string[],
  allowed: ReadonlySet<string>,
): ToolRestriction | undefined {
  const restrictable = [...new Set(inherited)].filter((name) => !RESERVED.has(name))
  if (restrictable.length === 0) return undefined
  const allow = restrictable.filter((name) => allowed.has(name))
  // `allow` is the precise form, but an empty `allow` is rejected — an app with
  // no capabilities denies the whole inherited surface instead.
  return allow.length > 0 ? { allow } : { deny: restrictable }
}

/**
 * Capability → global DSH tool names the app keeps.
 *
 * The table is `@moumantai/runtime`'s presets module (T4.8) — the same one that
 * decides which derived rows the app's preset carries, so the preset and this
 * allow-list can never disagree about what a grant means.
 */
export function capabilityToolNames(grants: readonly string[]): ReadonlySet<string> {
  try {
    return new Set(allowList(grants))
  } catch {
    // An unknown capability is the installer's error to report (it refuses the
    // install); an agent opening on a stale grant denies rather than widens.
    return new Set<string>()
  }
}
