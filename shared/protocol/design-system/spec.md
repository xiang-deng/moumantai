# shared/protocol/design-system

## Purpose

`design-system.yaml` is the single source of truth for every renderer's
component dictionary — treatments (kind × accent), alignments, arrangements,
image fit modes, compact authoring hints, and the normative layout-default
resolution rules — from which the TS / Kotlin / C / CSS bindings and both
prose specs are generated.

## Public API

The catalog is consumed through its generated bindings, never by reading the
YAML at runtime. TypeScript names below; `DesignSystem.kt` and
`design_system.h` expose the same surface in their own conventions
(`ds_button_resolve`, `Layout.resolveChildWidth`, …).

| Export | What it does |
|---|---|
| `DESIGN_SYSTEM` | The whole catalog as a frozen object — treatments, alignments, arrangements, fit modes. |
| `resolve<Component>Treatment(…)` | Semantic intent → `VariantSpec { kind, accent }` — the one entry point renderers use. The signature is **per component**, not uniform: `resolveButtonTreatment(emphasis?, tone?)` and `resolveCardTreatment(emphasis?, tone?)`; `resolveChipTreatment(tone?)`; `resolveFabTreatment(size?)` (the axis is in the API, no rule consults it yet); `resolveProgressBarTreatment()` and `resolveProgressRingTreatment()` take nothing. Every argument is an optional plain `string`. |
| `CHIP_SELECTED_TREATMENT` | The layered treatment a Chip takes while `selected` resolves true. |
| `resolve<Component>Variant(variant: string \| undefined \| null)` | Legacy `<kind>-<accent>` string → `VariantSpec`, for renderers that still carry a variant string (the ESP32 C leg). Falls back to the component's default. |
| `<component>Variants()` | Every legal variant string for a component, sorted — drives exhaustive renderer tests. The name is all-lowercase after the prefix: `buttonVariants`, `cardVariants`, `chipVariants`, `fabVariants`, `progressbarVariants`, `progressringVariants`. |
| `resolveImageFit(fit)` | Canonicalizes a fit alias (`cover` → `crop`) and falls back to the catalog default; `IMAGE_FIT_ALIASES` is the raw table. |
| `resolveChildWidth(parentKind, slotIndex, slotName, childKind, childVariant, ownKeyword)` / `resolveChildHeight(…)` | **Rule 13 of `../spec.md`.** Six **positional** arguments, not an options object: `parentKind: string \| null`, `slotIndex: number`, `slotName: string \| null`, `childKind: string`, `childVariant: string \| null`, `ownKeyword: string \| null`. Returns a `LayoutSizeResult` — the **lowercase** union `'fill' \| 'wrap' \| 'fixed' \| 'grow'`. A renderer must call these instead of pattern-matching face structure. |
| `resolveContainerChildGap(parentKind, childKind)` | The gap a container imposes between consecutive children: a spacing-token name (`'s'`, or `'none'` as the literal-zero sentinel), or `null` when the container declares no `child_gaps` policy. Each renderer maps the token name through `shared/tokens/{compact,expanded}.yaml`. |
| `ALIGNMENTS` / `ARRANGEMENTS` | Box alignment and Row/Column arrangement vocabularies. |
| `COMPACT_HINTS` | Per-component authoring bounds for compact screens (e.g. `ProgressRing.max_circular_size_dp`), enforced by `packages/app-sdk/src/face-validation.ts`. |
| `LAYOUT` | The raw `layout:` block, for tooling that needs the table rather than the resolver. |

## Dependencies

- `scripts/build-design-system.py` — the generator; `task design-system:gen`.
- `shared/tokens/` — the numeric token profiles the catalog's spacing and
  sizing names resolve against.
- Consumers: `packages/app-sdk` (authoring + face validation), the PWA
  renderer, the Android / Wear renderers, the ESP32 renderer (Rokid Glasses uses a monochrome HUD flattener with a curated subset).

## Constraints

- **Generated files are never hand-edited.** Everything in `generated/`, plus
  `authoring.md` and `rendering.md`, comes from `build-design-system.py`;
  `task design-system:gen-check` fails the build on drift.
- **No new wire schema for styling values.** The catalog is renderer-side and
  author-side only. The proto keeps `string`-typed style fields so an
  LLM-authored face can use a bespoke value without a schema bump
  (`../spec.md` rule 7).
- **Every `ComponentDef.component` variant needs a `layout.components.<Kind>`
  row.** Codegen fails closed when one is missing, which is what keeps rule 13
  honest as the oneof grows.
- **The catalog is alphabetically sorted** for commit stability.
- Conformance: `task test-layout-resolution` (4 legs: server, Android, Wear, ESP32) and
  `task protocol:lint-layout`.

## Example

```ts
import {
  resolveButtonTreatment,
  resolveChildWidth,
} from '@moumantai/protocol/design-system'

// Semantic intent from the wire → the pair the renderer paints with.
const treatment = resolveButtonTreatment('primary', 'error')
// → { kind: 'filled_container', accent: 'error' }

// The child declared no width, so the catalog decides — never the renderer.
const width = resolveChildWidth('Row', 1, null, 'Button', null, null)
// → 'wrap'
```

## Where to read the rules

| You are a… | Read |
|---|---|
| Face author (LLM or human) | [authoring.md](authoring.md) — modifier reference, per-component defaults, recipe sheet |
| Renderer implementer | [rendering.md](rendering.md) — algorithm, platform mappings, fallback rules, conformance |
| Either | `design-system.yaml` is the SSOT; both documents above are generated from it |

## Layout

```
shared/protocol/design-system/
├── design-system.yaml      ← SSOT
├── components.base.css     ← shared `.moumantai-*` base + typography (hand-written)
├── authoring.md            ← generated; for face authors
├── rendering.md            ← generated; for renderer implementers
├── spec.md                 ← this file
└── generated/
    ├── design-system.ts    ← TS module (host + PWA)
    ├── DesignSystem.kt     ← Kotlin object (Android + Wear)
    ├── design_system.{h,c} ← C bindings (ESP32)
    ├── design-system.css   ← CSS treatment rules (PWA)
    └── sdk-types.ts        ← typed unions for the app SDK
```
