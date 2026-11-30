# Patterns (`@moumantai/app/ui`)

Patterns are **SDK-only TS helpers** that emit primitive `ComponentDef[]` trees. Authors `import { hero, kpi, emptyState, actionRow } from '@moumantai/app/ui'` and compose them with primitives inside `<face>.compact.ts` / `<face>.expanded.ts` files. The patterns barrel is re-exported through `@moumantai/app/ui` — there is no separate patterns entrypoint.

**Every pattern returns an array, so every call site spreads it: `...kpi(...)`.** A pattern emits its container plus the children it names, all flattened into the face's `components` array — see `apps/spend-tracker/faces/summary/summary.compact.ts` for the real usage.

Patterns are **static** — they don't branch on form-factor at call time. The form-factor split happens at the file level (you author different IA per `.compact.ts` and `.expanded.ts`, and register each as its own entry in `faces`). Renderers translate primitives to native idiom per platform. The catalog's `compact:` blocks (in `shared/protocol/design-system/design-system.yaml`) declare per-form-factor sizing rules the renderers consume.

> **Bar to add a new pattern:** ≥2 apps need it (Brad Frost atomic-design rule). Until then, write inline primitives in the face file.

## Why patterns exist

Without patterns, every face hand-rolls "centered hero", "value + label tile", "empty state with CTA", and each app's version looks slightly different. Patterns absorb those repeated compositions into one source of truth with typed args — encoding not *what* you render but *how* it's composed.

## The set

### `hero(boxId, child): ComponentDef[]`

Wrap a single `ComponentDef` in a centered Box (`content_alignment: 'center'`) and return `[box, child]`. Pair with `scaffold('root', { body_kind: BodyKind.CANVAS })` so the body doesn't try to scroll. Use for glance faces (todo's today ring, a weather hero temp).

```ts
// today.compact.ts
import { defineFace } from '@moumantai/app'
import { scaffold, column, progressRing, text, pathRef, hero, BodyKind } from '@moumantai/app/ui'
import { resolve } from './today.resolve.ts'

export default defineFace({
  id: 'today',
  label: 'Today',
  kind: 'compact',                    // and a second entry with kind: 'expanded' in `faces`
  position: 0,
  viewToolDescription: 'Show progress ring + headline',
  resolve,
  components: [
    scaffold('root', { body: 'content', body_kind: BodyKind.CANVAS }),  // BodyKind enum from '@moumantai/app/ui' — never a string
    column('content', ['hero_box', 'headline'], { spacing: 8 }),
    ...hero('hero_box', progressRing('ring', pathRef('/percent'), 100, { size: 100 })),
    text('headline', pathRef('/headline')),
  ],
})
```

### `kpi(id, value, label, options?): ComponentDef[]`

Vertical value+label tile (Polaris MetricCard analog). Emits `column(id, [<id>__value, <id>__label])` plus the two texts; `options` overrides `valueTypography` (default `displayMedium`) and `labelTypography` (default `labelMedium`). Use for primary metrics: monthly spend, remaining tasks, today's calories.

```ts
import { kpi } from '@moumantai/app/ui'

// In a column's children list:
...kpi('total_kpi', pathRef('/summary/total'), 'spent this month'),
```

### `emptyState(id, message, options?): ComponentDef[]`

Uniform "nothing here" surface: a centered column holding `<id>__message` and, when `options.action` is given, an `<id>__primary` button. Remaining `options` keys are `ModifierProps` applied to the outer column — pass `visible` there so the whole block collapses when the list is non-empty.

```ts
import { emptyState, invokeTool, pathRef } from '@moumantai/app/ui'

// Inside the body's column children list:
...emptyState('empty_msg', 'No tasks yet', {
  visible: pathRef('/is_empty'),
  action: { label: 'Add task', action: invokeTool('add_task') },   // exactly these two keys
}),
```

### `actionRow(id, primary, secondary?): ComponentDef[]`

Primary (optionally + secondary) action row: emits `row(id, …)` with a `fab` at `<id>__primary` and, when `secondary` is given, a quiet-emphasis `button` at `<id>__secondary`. Each spec is `{ label, action, icon? }`. On Wear the renderer may upgrade a last-body FAB to M3 `EdgeButton`; the wire stays `Fab`.

```ts
import { actionRow, invokeTool } from '@moumantai/app/ui'

// As the last body child:
...actionRow('actions', { label: 'Log meal', action: invokeTool('add_meal') }),
```

Note the tension with `ux.md`: on the PWA the framework's chat FAB owns the bottom-right corner, so for a face's *primary* action prefer a top-of-column `chip`. `actionRow` is for faces whose renderer gives the bottom edge back (Wear's EdgeButton).

### The rest

| Pattern | Signature | Emits |
|---|---|---|
| `detailHeader` | `detailHeader(id, title, options?)` | `[topBar(id, title, options)]` — `options` is `TopBarOptions` (`navigation_action`, `actions`). Expanded faces only |
| `sectionHeader` | `sectionHeader(id, title, { supporting?, visible? })` | one bold `labelLarge` text; with `supporting`, a column of title + `labelSmall` subtitle |
| `statusBadge` | `statusBadge(id, label, { icon?, selected?, tone? })` | `[chip(...)]` — "LIVE", "FINAL", "OVERDUE" |
| `loadMore` | `loadMore(id, label, action, { enabled?, icon? })` | `[button(...)]` at quiet emphasis with a default `expand_more` icon |

## Form-factor recipes (which IA on which form-factor)

**Compact variant (≤240dp; watch, small peripheral)** — glanceable: ≤3 visible items above the fold, read in 1–2 seconds (>6 children in a compact body is warned). `BodyKind.CANVAS` for a fixed glance, `BodyKind.LIST` for a scrolling list. Lean on `hero` for the primary visual, `kpi` for a single metric, `emptyState` for the empty case. Avoid a horizontal `row` of chips (>2 selectable chips is warned; it overflows round screens), a ring above 100dp (also warned), and 3-column card layouts.

**Expanded variant (phone / tablet / wide web / HMI panel)** — information-dense: header + body + actions, 10–30 seconds of dwell. Typically `BodyKind.LIST`. Same vocabulary composed differently: a `row` of three `kpi`s instead of one stacked KPI, full filter chips in a `row`, multi-column cards. Declare a `topBar` (or `detailHeader`) and name it in `scaffold({ top_bar })`.

## What's NOT a pattern

- **Domain-specific compositions** (e.g. `gameCard`, `weatherDayRow`): live in `faces/<face>/<face>.parts.ts` as app-local helpers, written with `defineWidget` so every internal id is namespaced under `<instanceId>__`. Promote to the SDK only when ≥2 apps need them.
- **Chrome / layout primitives**: `scaffold`, `column`, `row`, `card`, `box`, `topBar` are primitives, not patterns. Import them from `@moumantai/app/ui` and call them directly.
- **Data binding**: `pathRef('/foo')` and `invokeTool(...)` are in `@moumantai/app/ui`, not patterns.

## How patterns compose with `body_kind`

`scaffold('root', { body: 'content', body_kind: BodyKind.LIST | BodyKind.CANVAS })` (the `BodyKind` enum from `@moumantai/app/ui` — never a string; a string serializes to `NaN` and the face is refused at registration) tells the renderer what to do with the body:

- **`BodyKind.LIST`** (default): renderer wraps the body component in its native lazy/scrollable container — `LazyColumn` (phone), `TransformingLazyColumn` (Wear M3), a scrolling div (web), a scrollable `lv_obj_t` (ESP32). Each top-level body child becomes one item. Authors don't write `column(scroll: true)` on the body.
- **`BodyKind.CANVAS`**: renderer renders the body bounded + centered, no scroll. For glance faces. Use `hero` + a one-line `text` as the typical canvas content.

When `body_kind` is unset, renderers default to `BodyKind.LIST` (safe choice — fits any face that has scrolling content).

## See also

- `packages/app-sdk/src/ui/patterns/` — the pattern sources; each carries a worked `@example`.
- `shared/protocol/design-system/authoring.md` — generated catalog reference (primitives + their `compact:` policies).
- `shared/protocol/design-system/rendering.md` — renderer-implementer guide (how each platform translates primitives + body_kind).
- `apps/spend-tracker/faces/summary/` — canonical reference face, both variants (read end-to-end).
