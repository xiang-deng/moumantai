import type { FaceDefinition, StalenessRecord } from '@moumantai/app'
import { SizeClass } from '@moumantai/protocol/generated/moumantai/v1'
import type { Action, ComponentDef } from '@moumantai/protocol/generated/moumantai/v1'
import type { BetterSQLite3Database } from 'drizzle-orm/better-sqlite3'
import { enforceFaceValidation } from '@moumantai/app/face-validation'
import type { AppKv } from '@moumantai/app'

export interface FaceResolveDeps {
  db: BetterSQLite3Database | undefined
  kv?: AppKv
  paramsByFaceId?: Record<string, Record<string, unknown>>
  staleness?: (taskId: string) => StalenessRecord
  faceStaleness?: (faceId: string, params: Record<string, unknown>) => StalenessRecord | null
  context?: Record<string, unknown>
  /**
   * Where a throwing resolver is reported. Defaults to `console.error`, which
   * only the author-facing tools should ever fall back to — the face runtime
   * always passes `ctx.logger.error`.
   */
  onError?: (faceId: string, error: unknown) => void
}

const PARAMS_DATA_KEY = '$params'

interface RegisterOpts {
  source?: string
  skipValidation?: boolean
  /**
   * Where the SDK's authoring WARNINGS go (an unknown image fit, a compact face
   * a watch will not fit). Defaults to `console.warn`, which is right for an
   * app author's own tests and wrong for a running host: a warning on stdout is
   * invisible to whoever is reading the log. The data plane passes
   * `ctx.logger.warn`. There is no `moumantai app validate` verb and none is
   * planned — the author's copy of these warnings rides back on the install
   * response, which is what the CLI prints.
   */
  warn?: (line: string) => void
}

export interface FaceVariantSet {
  default: FaceDefinition
  variants: Partial<Record<SizeClass, FaceDefinition>>
  /** component id → its `Action`, indexed once per registration. */
  actions: Map<string, Action>
}

/**
 * Index a face's components by id → action.
 *
 * A face's `components` array is FLAT: layout components reference their
 * children by id, so a tap's component id is a direct lookup and there is no
 * tree to walk.
 */
function indexActions(components: readonly ComponentDef[]): Map<string, Action> {
  const out = new Map<string, Action>()
  for (const def of components) {
    // TopBar names its Action `navigation_action`; every other Action-bearing
    // component calls the field `action` (it is the only exception — TopBar's
    // `actions` is a list of child component ids, which index themselves).
    // Reading only `action` left a TopBar's back button unresolvable by
    // component id, and that stayed invisible for as long as `resolve()` could
    // fall back to treating the tap's `action_id` as a tool name.
    const value = def.component?.value as { action?: Action; navigationAction?: Action } | undefined
    const action = value?.action ?? value?.navigationAction
    if (def.id && action) out.set(def.id, action)
  }
  return out
}

/**
 * Every tappable component across the default AND every size variant.
 *
 * A control that exists only on the expanded layout (a wider screen has room
 * for a button the watch does not) must still resolve by component id when
 * that device taps it. Variants are indexed first so the default wins when
 * two variants reuse one id for the same control.
 */
function indexAllActions(set: FaceVariantSet): Map<string, Action> {
  const merged = new Map<string, Action>()
  for (const variant of Object.values(set.variants)) {
    if (variant) for (const [id, action] of indexActions(variant.components)) merged.set(id, action)
  }
  for (const [id, action] of indexActions(set.default.components)) merged.set(id, action)
  return merged
}

/** `defineFace({ kind })` → the size class that variant serves. */
const KIND_TO_SIZE_CLASS = {
  compact: SizeClass.COMPACT,
  expanded: SizeClass.EXPANDED,
} as const satisfies Record<NonNullable<FaceDefinition['kind']>, SizeClass>

/**
 * Load an app's declared faces into a registry.
 *
 * A v2 artifact is one bundle, so a size variant cannot be a second FILE the
 * way v1 discovered `face.expanded.ts` on disk — it is a second entry in
 * `spec.faces` carrying the same `id` and a `kind`. Defaults are registered
 * first so a variant never becomes the fallback for size classes it was not
 * written for.
 */
export function registerFaces(
  registry: FaceRegistry,
  faces: readonly FaceDefinition[],
  opts: RegisterOpts = {},
): void {
  for (const face of faces) {
    if (!face.kind) registry.register(face, opts)
  }
  for (const face of faces) {
    if (face.kind) registry.registerVariant(face.id, KIND_TO_SIZE_CLASS[face.kind], face, opts)
  }
}

export class FaceRegistry {
  private faces = new Map<string, FaceVariantSet>()

  register(face: FaceDefinition, opts: RegisterOpts = {}): void {
    if (!opts.skipValidation) enforceFaceValidation(face, opts.source, opts.warn)
    const existing = this.faces.get(face.id)
    if (existing) {
      existing.default = face
      existing.actions = indexAllActions(existing)
    } else {
      this.faces.set(face.id, {
        default: face,
        variants: {},
        actions: indexActions(face.components),
      })
    }
  }

  registerVariant(
    faceId: string,
    sizeClass: SizeClass,
    face: FaceDefinition,
    opts: RegisterOpts = {},
  ): void {
    if (!opts.skipValidation) enforceFaceValidation(face, opts.source, opts.warn)
    const existing = this.faces.get(faceId)
    if (existing) {
      existing.variants[sizeClass] = face
      existing.actions = indexAllActions(existing)
    } else {
      this.faces.set(faceId, {
        default: face,
        variants: { [sizeClass]: face },
        actions: indexActions(face.components),
      })
    }
  }

  /**
   * The `Action` a component id carries, or `undefined`.
   *
   * Component id IS the action identity on the wire (plan §1.6), and since
   * Round 2 it is the only one — a caller that sends a tool name gets
   * `undefined` here and an error from `resolve()`, rather than a reverse scan
   * that could not tell two controls wired to one tool apart.
   */
  actionFor(faceId: string, componentId: string): Action | undefined {
    return this.faces.get(faceId)?.actions.get(componentId)
  }

  remove(faceId: string): boolean {
    return this.faces.delete(faceId)
  }

  get(faceId: string): FaceDefinition | undefined {
    return this.faces.get(faceId)?.default
  }

  /**
   * The face definition to render for a device's size class. An author
   * registers `compact` / `expanded` variants for the same face id; the
   * default is used for any size class without one.
   */
  selectForSize(faceId: string, sizeClass: SizeClass): FaceDefinition {
    const set = this.faces.get(faceId)
    if (!set) {
      return {
        id: faceId,
        label: '',
        position: 0,
        viewToolDescription: '',
        components: [],
        resolve: () => ({}),
      }
    }
    return set.variants[sizeClass] ?? set.default
  }

  list(): FaceDefinition[] {
    return [...this.faces.values()].map((s) => s.default).sort((a, b) => a.position - b.position)
  }

  get size(): number {
    return this.faces.size
  }

  resolveOne(faceId: string, deps: FaceResolveDeps): Record<string, unknown> {
    const face = this.faces.get(faceId)?.default
    if (!face) return {}
    const params = deps.paramsByFaceId?.[faceId] ?? {}
    const selfStaleness =
      face.refresh && deps.faceStaleness ? () => deps.faceStaleness!(faceId, params) : undefined
    try {
      const data = face.resolve({
        // An app that declares no Drizzle schema (Home) has no database, and
        // its faces never read `db`; every installed app always has one.
        db: deps.db as BetterSQLite3Database,
        kv: deps.kv,
        params,
        staleness: deps.staleness,
        context: deps.context,
        ...(selfStaleness ? { selfStaleness } : {}),
      })
      return { ...data, [PARAMS_DATA_KEY]: params }
    } catch (err) {
      const report =
        deps.onError ?? ((id, error) => console.error(`[face] resolve error for "${id}":`, error))
      report(faceId, err)
      return { [PARAMS_DATA_KEY]: params }
    }
  }

  resolveAll(deps: FaceResolveDeps): Map<string, Record<string, unknown>> {
    const result = new Map<string, Record<string, unknown>>()
    for (const faceId of this.faces.keys()) {
      result.set(faceId, this.resolveOne(faceId, deps))
    }
    return result
  }
}
