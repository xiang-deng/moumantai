# Faces (`defineFace`)

A face is a full-screen, read-only view of app data. It has a **resolver** that produces a nested object and a **component tree** that binds to it via `pathRef(...)`.

Read `apps/spend-tracker/faces/summary/` or `apps/diet-tracker/faces/today/` end-to-end before writing a face. This file states the rules; the apps show the shape.

## Signature

From `packages/app-sdk/src/types.ts` and `packages/app-sdk/src/define-face.ts`:

```ts
type FaceResolve = (ctx: {
  db: AppIo['db']                                // Drizzle, synchronous
  kv?: AppKv
  params: Record<string, unknown>
  staleness?: (taskId: string) => StalenessRecord
  selfStaleness?: () => StalenessRecord | null
  context?: Record<string, unknown>
}) => Record<string, unknown>

interface FaceDefinition {
  id: string                                     // singular, stable ('today', 'history')
  label: string                                  // user-facing ('Today', 'This week')
  position: number                               // 0 = landing face
  viewToolDescription: string                    // REQUIRED, always
  components: ComponentDef[]
  resolve: FaceResolve
  kind?: 'compact' | 'expanded'                  // the size class this entry serves
  params?: Record<string, ToolParameter>         // optional typed view-state
  paramsVersion?: number                         // positive integer; defaults to 1
  paramsMerge?: 'replace' | 'merge'              // defaults to 'replace'
  refresh?: FaceBoundRefresh                     // { every, warmup?, run }
}
```

The resolver is a deliberate **subset** of `AppIo`: it may read (`db`, `kv`, `context`) but has no `setContext`, no `http`, no `cacheAsset`. Work that writes or reaches upstream belongs in a tool or a refresh task.

`defineFace` throws at definition time on a missing required field, a `paramsMerge` outside `replace | merge`, `paramsMerge: 'merge'` without `params`, a `paramsVersion` that is not a positive integer, or a malformed `refresh` (`every` must match `/^\d+(s|m|h)$/`). Each of those would otherwise *degrade* silently rather than fail.

**`kind` is the only source of truth for which size class an entry serves.** The `.compact.ts` / `.expanded.ts` filenames are a convention for humans — nothing scans the directory.

## Parameterized faces (steerable views)

A face can declare `params` to expose typed view-state the agent can change via chat. The framework synthesizes a `view_<faceId>` tool for **every** face — that call is how the model puts the user on a screen at all — and the declared `params` are what make it take arguments. Reset = `view_<faceId>({})`.

Rules:
- All params must be **optional** (`required: true` is a validation error). Resolvers fill defaults via `params.x ?? fallback()`, which keeps `view_<faceId>({})` a clean reset path.
- `params` uses the `ToolParameter` vocabulary — `{ type: 'string' | 'number' | 'boolean', description?, required? }`. That is the **face view-state** vocabulary; a *tool's* inputs are a zod schema instead (see `tools.md`).
- `paramsMerge` defaults to `'replace'` (each call replaces the whole bag). Multi-dimension filter chips opt into `'merge'`, where omitted fields keep their value and an explicit `null` clears one dimension. State which you chose in `viewToolDescription`.
- `paramsVersion` defaults to 1; bump it on a breaking schema change. Stored bags are compared for **equality** against it and stale rows are swept on the next activation or update.
- The face `id` cannot start with `view_`, and no app tool may either (install refuses one).
- Params describe **how** data is shown, not **what** data exists. Mutations stay in tools.

Components read current view-state at `pathRef('/$params/<key>')` — the framework injects validated params under `$params` after the resolver returns, so "Showing April 2026" needs no extra plumbing.

Declare `params`, `viewToolDescription` and `resolve` **once** in `<face-id>.resolve.ts` and import them into both variants (spend-tracker's summary face is the model):

```ts
export const summaryParams: Record<string, ToolParameter> = {
  month:    { type: 'string', description: 'Month to summarize, YYYY-MM. Defaults to the current month.' },
  category: { type: 'string', description: 'Category id to filter by. Omit to include all categories.' },
}

export const resolve: FaceResolve = ({ db, params }) => {
  const view = params as SummaryParams          // the one narrowing point
  const month = view.month ?? currentMonth()
  // … query with month + optional category filter
}
```

Persistence: view-state is stored **per device**, keyed `(deviceId, appId, faceId)` in the host's control-domain `face_state` table, alongside the `paramsVersion` it was written under. Each device has its own view of the same face; a new device starts from defaults. `setParams` validates against the declared `params` and refuses a face that declares none.

## Four files per face, one subdirectory

```
faces/today/
  today.resolve.ts     # `export const resolve: FaceResolve` + the shared params + viewToolDescription
  today.parts.ts       # components shared by variants, via defineWidget (optional)
  today.compact.ts     # defineFace({ kind: 'compact',  … }); mandatory
  today.expanded.ts    # defineFace({ kind: 'expanded', … }); mandatory
```

The filenames are a convention for humans, **not** a discovery mechanism: an app is bundled into ONE esbuild artifact, so nothing scans the directory. Every variant file is imported by `index.ts` and listed in `faces` (see below).

Both variants are required for every face. Authoring two files (not one with branching) forces the author to think about each form-factor's information architecture — watch wants ≤3 visible items / glance-shaped; phone wants density / list-shaped. The flat layout (`faces/today.ts`) is not supported.

## Critical rules — canonical home for these

### 1. Root component id MUST be `"root"`

Face validation errors out on a face with no `id === 'root'` component, and on a root whose component case is not `Scaffold` or `Column`:

```ts
scaffold('root', { body: 'content' })   // correct
scaffold('main', …)                     // missing-root: the app refuses to install
```

### 2. Prop keys are `snake_case`

`scaffold`, `topBar`, `listItem`, `list`, and other component builders accept option keys in snake_case: `top_bar`, `trailing_content`, `leading_icon`, `navigation_action`, `horizontal_alignment`, `body_kind`. NOT camelCase.

```ts
// Right
scaffold('root', { body: 'content', top_bar: 'top' })
listItem('row', 'headline', { supporting: 'sub', trailing_content: 'icon_right' })

// Wrong — silent failure
scaffold('root', { body: 'content', topBar: 'top' })
listItem('row', 'headline', { trailingContent: 'icon_right' })
```

Builder **function names** are camelCase (`topBar`, `switchToggle`, `dateTimeInput`); only the **option keys inside the options bag** are snake_case. The generated `*Options` interfaces (`packages/app-sdk/src/ui/generated/options.ts`) are the compile-time truth, so `task apps:typecheck` catches a misspelled key.

### 3. Children reference siblings by id string

Every component has a unique id within the face; parents reference children by those ids, and every reference must resolve to a component in the same face (`unknown-ref` is an error, `duplicate-id` too):

```ts
column('content', ['total_label', 'total_value', 'recent_list'], { spacing: 8 })

// list: the third arg is the template id — another component in the same array
list('recent_list', '/recent_expenses', 'expense_item'),
listItem('expense_item', pathRef('$.description'), { … }),
```

The template is instantiated once per row with `$` scoped to that row. A form-binding input (`textField` always; `checkBox` / `switchToggle` / `slider` / `select` / `dateTimeInput` without an `action`) inside a template is an error — every row would write to the same `/$form/<id>`. Lift it into a `modal` opened by tapping the row, or give it an `action`.

Component ids shared by a `defineWidget` body are namespaced for you: `scope.id('foo')` becomes `<instanceId>__foo`.

### 4. `pathRef` has two forms

```ts
// Absolute — starts with `/`, resolves against resolver output
pathRef('/summary/total')   // resolver.summary.total
pathRef('/$params/month')   // the validated view-state

// Template-scoped — starts with `$`, resolves against the current list row
pathRef('$.description')    // row.description, inside a list item template
```

Never use `$.foo` outside a list template — no scope. Never use `/foo` inside one to reach row fields. Mixing them is the #1 cause of silent empty renders. (`pathRef` just returns `{ path }`; the builders coerce it into the matching typed `Dynamic*` message.)

### 5. Resolver shape ↔ `pathRef` paths are one contract

If the resolver returns `{ summary: { total: '$10' } }`, a component can use `pathRef('/summary/total')`. Rename the field and every `pathRef` referencing it goes silently empty — no error, just a blank render. `task apps:typecheck` cannot see path strings, so the checks that matter are a resolver assertion plus `real-apps.test.ts` resolving the face for real.

### 6. Variants share the resolver

All variant files import `resolve` (and the shared `params` / `viewToolDescription`) from the same `<face-id>.resolve.ts`. Layouts differ; data does not.

## CRITICAL: register EVERY size variant in `faces`

`AppSpec.faces: [...]` must list **every size variant of every face**. There is no file scan: an app is one esbuild artifact, and a size variant is a second `defineFace` entry carrying the same `id` and its own `kind`. Listing only the compact entry means every phone renders the compact layout.

```ts
// index.ts — RIGHT
import todayCompact from './faces/today/today.compact.ts'
import todayExpanded from './faces/today/today.expanded.ts'
faces: [todayCompact, todayExpanded]

// index.ts — WRONG — phones get the watch layout
import todayCompact from './faces/today/today.compact.ts'
faces: [todayCompact]
```

Order matters in one respect: `registerFaces` registers kind-less entries first, then variants, and the **first** entry seen for an id becomes the face's `default`. `FaceRegistry.list()` — which drives the app's face list, its `position` ordering, and the synthesized `view_<faceId>` tool's schema and description — reads that default; only the per-size `components` come from the matching variant. So keep `params`, `label`, `position` and `viewToolDescription` in one shared module that both files spread (or read off the other variant, as `apps/scoreboard/faces/game/game.expanded.ts` does): two hand-maintained copies drift silently.

This is the #1 footgun this skill exists to prevent — and it is the exact inverse of the v1 rule, which had the loader discover `face.expanded.ts` on disk and told authors to register the default only.

## Size-class dispatch

There are exactly two size classes, derived by the host from the device's reported width: `SIZE_CLASS_COMPACT` (≤240dp — watch, small peripheral) and `SIZE_CLASS_EXPANDED` (>240dp — phone, PWA, tablet, HMI panel). `kind: 'compact' | 'expanded'` maps one entry to one of them; an entry with **no** `kind` becomes the face's `default`.

`FaceRegistry.selectForSize(faceId, sizeClass)` returns `variants[sizeClass] ?? default`. So a face with only a compact entry still renders on a phone — it renders the *compact* layout, which is the failure this section exists to prevent. Typical app: one `'compact'` entry and one `'expanded'` entry per face, no kind-less entry at all.

## Compact-first (≤240dp constraints)

The compact variant must work from a 192dp watch through a 240dp peripheral. Face validation warns (never errors) when it won't:

- No TopBar — `scaffold('root', { body: 'content' })`, body slot only. And no `fab`: the framework's chat FAB owns the bottom-right corner.
- Tight spacing (`{ spacing: 8 }`); more than **6** children in the compact body is warned.
- Prefer `progressRing` over `progressBar`; a ring above **100dp** is warned.
- Avoid wide `row`s — more than **2** selectable chips is warned, because a horizontal chip row overflows a round screen.

The expanded variant adds TopBar + wider spacing. Don't invert — phone-first → watch subtraction breaks.

## `position` ordering

Faces are sorted by `position` ascending. Start at 0; 0 is where the user lands.

## What NOT to put in a face

- Mutations. Faces are read-only; a component's `action` invokes a tool.
- Network I/O. `resolve` has no `http` / `cacheAsset` by construction.
- Business logic beyond shaping data. Extract domain math into helpers; keep resolvers thin.
- `await`. `FaceResolve` is sync; Drizzle `.get()` / `.all()` / `.run()` are sync.

## Validation

There are no MCP validator tools. What actually checks a face:

1. **`defineFace`**, at module evaluation — the definition-time rejections under Signature.
2. **`enforceFaceValidation`** (`packages/app-sdk/src/face-validation.ts`), from `FaceRegistry.register` and again in the installer's stage validation. Errors: `missing-root`, `duplicate-id`, `unknown-ref`, `list-template-input`, `missing-view-tool-description`, `required-face-param`, `reserved-face-id-prefix`. Warnings: `unknown-variant` (an unknown image `fit`) and `compact-discipline`. It also **encode-probes** every component with `toBinary`, which is what catches `body_kind: 'canvas'` — a string where the `BodyKind` enum belongs serializes to `NaN`.
3. **Install-time**: every action must name a tool that exists and is `invocation.ui === 'direct'` (`packages/runtime/src/install/validate.ts`).
4. **`task apps:typecheck`** — prop names against the generated `*Options`, resolver usage, imports.
5. **`packages/runtime/tests/composition/real-apps.test.ts`** — resolves every face in BOTH size classes on a real profile. This is the gate that catches a missing variant.

## Source of truth

- `packages/app-sdk/src/types.ts` — `FaceDefinition`, `FaceResolve`, `ToolParameter`, `FaceBoundRefresh`.
- `packages/app-sdk/src/define-face.ts` / `face-validation.ts` — what `defineFace` and registration reject.
- `packages/app-sdk/src/ui/common.ts` — `pathRef`, `invokeTool`, `ModifierProps`, `Dynamic*` coercion.
- `packages/runtime/src/faces/face-loader.ts` — `registerFaces`, `register` vs `registerVariant`, `selectForSize`, `$params` injection.
- `packages/runtime/src/faces/index.ts` — `getParams` / `setParams`, `face_state` persistence, the stale-params sweep.
- `apps/spend-tracker/faces/summary/`, `apps/diet-tracker/faces/today/` — canonical per-face subdirs.
