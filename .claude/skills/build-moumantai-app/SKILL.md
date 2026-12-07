---
name: build-moumantai-app
description: Build a new Moumantai mini app plugin end-to-end (design doc → Drizzle schema → TDD tools → Moumantai UI faces with size-class variants → Playwright E2E proof). Use when the user asks to create, scaffold, build, or add a new mini app, plugin, or Moumantai app in this repo.
version: 0.6.0
---

# build-moumantai-app

Drive a new Moumantai mini app through the full staff-engineer lifecycle. The skill's value is **phase gates**, not just templates: no business logic before a design doc (and the user's plan approval); every face/tool validated as you write it; no hand-off until `task apps:typecheck` and the host's own gates pass.

Read `apps/spend-tracker/**`, `apps/diet-tracker/**`, `apps/scoreboard/**`, `apps/todo/**`, `apps/agent-deck/**`, `apps/field-lens/**`, and `apps/market-pulse/**` for canonical examples — they cover list, glance/hero, multi-section/filtered, List ↔ Detail, external HTTP, and DSH companion bridge shapes. Everything else you need is in this skill's `references/`. An app runs **on the host**, in-process with the runtime — it never imports from `clients/`.

**Compact screens are first-class.** Every face has TWO variants: a `kind: 'compact'` face for Wear OS (≤240dp) and Rokid Glasses (`DeviceClass.GLASS`, always classified `COMPACT` despite 320dp optical canvas), and a `kind: 'expanded'` face for wider clients (phone, PWA, and the 320dp ESP32 panel). The compact variant is NOT a shrunken expanded face — it's a *glance-first* IA with ≤3 visible items, optionally `body_kind: BodyKind.CANVAS` (the `BodyKind` enum from `@moumantai/app/ui` — never a string) for a fixed glance, or the default list for a vertical scroll. Use the `@moumantai/app/ui` patterns (`hero`, `kpi`, `emptyState`, `actionRow`) to compose consistently across faces. See `references/patterns.md`.

**Anchor to real contracts, don't assume.** Copy the framework shape (`defineTool`/`defineFace`/schema/components) from a canonical app — not from memory. When the app integrates an **upstream API**, verify the *real* contract before coding against it: use `WebFetch` to read the API/docs and `WebSearch` to find them, and confirm endpoint/slug, response shape, status codes, and edge cases (especially the **timezone** of timestamps — see `references/external-data-apps.md`). Code is truth; docs and memory are claims that drift.

## Think in faces (the IA that makes an app feel like an app)

The framework's renderer is a **2D pager**: horizontal swipes move between *apps*, vertical swipes move between *faces within an app*. A user's experience of your app is a stack of full-screen, glance-optimized views they swipe through. That shapes the design:

- **One face is almost never enough.** An app with a single "summary" face is a dashboard, not an app. Real apps have a primary view (what the user came for) and 1–3 supporting views (recent history, goals, settings, a detail/add view).
- **Each face has a distinct job** — not "summary plus details" but "Today" vs "History" vs "Goals", each pulling from the same DB through its own resolver, each rendering its own compact + expanded layouts.
- **Faces are cheap.** Four short `.ts` files per face. A 3-face app is ~12 face files, which is why we use per-face subdirs.
- **`position` is the reading order.** 0 is the default view the user lands on. Primary task first.
- **User-facing labels beat engineer-speak.** Face id is `today`, not `summary_face`; label is `"Today"`, not `"Summary"`. Think like the App Store.

Examples of real-app IA (what to aim for):

| App | Faces (position-ordered) |
|---|---|
| Diet tracker | Today → History → Goals |
| Habit tracker | Streaks (today) → Calendar → Goals |
| Reading list | Reading → Finished → To-read |
| Spend tracker (minimal) | Summary (today) → History → Categories |

A single-face app is rare and should be an explicit choice in the design doc, not a default.

## Pinned naming conventions

`package.json#moumantai` is validated by zod at install time (`packages/runtime/src/install/manifest.ts`) and the rest is enforced by `tsc`; the table here is for reading while you design:

| Thing | Style | Example |
|---|---|---|
| App id (`package.json#moumantai.id`) | kebab-case, `/^[a-z0-9]+(-[a-z0-9]+)*$/`, never `home` | `diet-tracker` |
| npm package name | `@moumantai-apps/<app-id>` | `@moumantai-apps/diet-tracker` |
| Table name | plural snake_case | `meals`, `reading_sessions` |
| Column name | snake_case | `meal_type`, `calories` |
| Tool name | snake_case, verb-first; never the reserved `view_` prefix, never `update_context` | `add_meal`, `delete_meal`, `daily_summary` |
| Face id | singular | `summary`, `today` |
| Face variant file | `<faceId>.{compact\|expanded}.ts` (explicit) | `today.compact.ts`, `today.expanded.ts` |
| Component id (in a face) | snake_case, stable — it is the tap identity on the wire | `total_label`, `recent_list`, `meal_row` |
| App entry | `export default defineApp({ … })` in `index.ts` | — |

## How you run (read this first)

You run **in the repo checkout** with the normal tools: Read/Write/Edit and Bash. Your app package lives at `apps/<app-id>/` (the `apps/` submodule of `moumantai-apps`).

- `node`, `npm`, `npx` and `task` are mise-managed — invoke them as `mise exec -- <cmd>` so you get the pinned Node 24.22.
- Inside DSH Desktop / Web with `@moumantai/dsh-companion`, use `moumantai_list_apps`, `moumantai_link_app`, `moumantai_inspect_face` (which validates both `expanded`/`compact` protobuf JSON encoding and synchronous `resolve`), and `moumantai_approve_app`. From a standalone CLI checkout, your validation loop is the CLI plus the host's own gates:

  | What you want to check | Command |
  |---|---|
  | Migrations after a schema edit | `npx moumantai app migrate-gen apps/<app-id>` (needs no running host) |
  | Types, across every app, against the current SDK | `task apps:typecheck` |
  | The app on a live host, from your checkout | `npx moumantai app link apps/<app-id>` then `npx moumantai app approve <app-id>` |
  | Rebuild + hot-swap on every source change | `npx moumantai dev` instead of `npx moumantai start` |
  | That a real app still builds, migrates and composes | `packages/runtime/tests/composition/real-apps.test.ts` (via `task host:test`) |
  | The full UI flow | `task e2e` |

- Read `apps/spend-tracker`, `apps/diet-tracker`, `apps/scoreboard`, `apps/todo` for the canonical idioms and match their style.
- This skill's `templates/` dir holds the canonical file shapes — read them when authoring.
- Framework tests live in `packages/**/tests/` and must **never** import from `apps/`. App-specific tests belong in the apps repo.

## The workflow

### Phase 1 — Design + plan gate

Author `design.md` (from `templates/design.md.tmpl`) before writing logic. Contents:

1. **Product brief** — one-sentence pitch + 3–5 user stories.
2. **Data model** — table list with columns; justify each by a user story.
3. **Tool inventory** — for each tool: `{name, purpose, Zod input, success criterion}`. Orphan tool = smell.
4. **Face inventory** — for each face: `{id, purpose, resolver output shape, size variants}`. **The resolver shape IS the contract.**
5. **Size-class plan** — both `compact` and `expanded` are mandatory for every face; say what each shows.
6. **Test plan** — one case per tool + per face resolver; the E2E cases (launcher, compact-renders, variant-renders, mutation-visible).

See [design-doc-rubric.md](references/design-doc-rubric.md) — load before writing the design doc.

**Gate**: `design.md` covers all six sections.

**Plan-approval gate (STOP here).** After writing `design.md`, reply with a short
plan the user can actually review — the app's one-line pitch, the faces (with
size variants), the tools, the data model, the `capabilities` it will request,
and anything external (APIs/keys) — then **end your turn**. Do NOT scaffold or
write any `.ts` until the user confirms; they may want to adjust scope first, and
building all six phases is a long, expensive turn to redo. On the next turn
proceed to Phase 2 if they approved, or revise `design.md` per their feedback and
re-present. App creation is always non-trivial, so the gate is unconditional.

### Phase 2 — Package manifest + entry

Create `apps/<app-id>/package.json` with the npm identity (`@moumantai-apps/<app-id>`, `"type": "module"`), the `@moumantai/app` + `drizzle-orm` + `zod` dependencies, and the **`moumantai` section** — the whole authored manifest:

`id` (kebab-case), `displayName`, `description`, `icon` (a **Material Symbols name**, never a path or emoji), `color`, `entry` (`"./index.ts"`), `capabilities` (from `http` · `assets` · `credentials` · `notifications` · `background` — request only what you use), `sdk` (the `@moumantai/app` range, **required**), `settingsVersion`.

There is no `manifest.ts` and no `AppManifest` type; `version` is npm's. `index.ts` does `export default defineApp({ … })` — no factory, no `migrationsFolder`, no `__dirname`. Import each tool and **each face variant** and list them in `tools: [...]` / `faces: [...]` as you author them. See [app-structure.md](references/app-structure.md) and `templates/index.ts.tmpl`.

### Phase 3 — Schema + migration

Write `schema.ts` with your real tables (see [schema.md](references/schema.md)) — `sqliteTable()` plus `...id()` and `...timestamps()` from `@moumantai/app`. Then generate and **commit** the migrations:

```bash
mise exec -- npx moumantai app migrate-gen apps/<app-id>
```

Migrations live in the app package's own `drizzle/` and the installer reads `drizzle/meta/_journal.json`; an app with no committed SQL boots with no tables. **Schema FIRST, then the code that uses the columns.**

### Phase 4 — Tools

Write each `tools/<verb-noun>.ts` with `defineTool()`:

- `input` is a **Zod schema** (`z.object({ … })` with `.describe()` on each field — the model reads those descriptions). There is no `parameters` vocabulary and no `as` casts.
- `execute: (ctx, args) => Promise<{ result, error?, missing? }>` — the context first (`ctx.db` is the typed Drizzle handle), the parsed args second.
- **Every field must have a JSON form.** Arguments arrive as JSON, so `defineTool` now **throws at definition time** on a construct JSON cannot carry — `z.date()` (and `z.coerce.date()`), `z.bigint()`, `z.map()`, `z.set()`, `z.symbol()`, `z.nan()`, `z.undefined()`, `z.void()`, `z.function()`, `z.custom()` / `z.instanceof()`. Declare the JSON shape and convert inside `execute`: an ISO-8601 `z.string()` for a date (`z.string().regex(/^\d{4}-\d{2}-\d{2}$/)`, then `new Date(args.due_date)`), a `z.string()` for a bigint, an object or array for a Map or Set.
- `execute` always returns a `result`. `{ result: <value> }` on success, `{ result: null, error: '…' }` on a handled failure — an `{ error }`-only object does not typecheck, because `ToolResult.result` is required.
- `invocation` defaults to `{ model: true, ui: 'forbidden' }`. A tool a face taps needs `ui: 'direct'`.
- `timeoutMs` is optional; declaring it asserts the body observes `ctx.signal`.

See [tools.md](references/tools.md). Check as you go with `task apps:typecheck`.

### Phase 5 — Faces

Once per face in the design. Create `faces/<id>/<id>.compact.ts`, `<id>.expanded.ts`, `<id>.parts.ts`, `<id>.resolve.ts` following this skill's `templates/face.*.tmpl` (and the real apps). Then:

- The resolver is a **synchronous** pure `({ db, params }) => object` (NEVER `async` — `ctx.db` is synchronous `better-sqlite3`, and returning a `Promise` sanitizes to `{}`). Declare it, `params` and `viewToolDescription` **once** in `<id>.resolve.ts` and import them into both variants, so the `view_<faceId>` tool the model sees is identical either way.
- `progressBar(id, value, max, options?)` and `progressRing(id, value, max, options?)` take numeric `max` as the **3rd positional argument** (not inside `options`).
- `body_kind` is the `BodyKind` enum from `@moumantai/app/ui`, never a string.
- `kind` is `'compact'` or `'expanded'` and nothing else — `defineFace` throws on any other value (a typo used to register the variant under a size class no device asks for). Omit `kind` only for a deliberate one-layout-fits-all face.
- **Register EVERY size variant in `index.ts`.** A v2 artifact is one bundle: there is no on-disk file scan and nothing auto-loads (v1's `.expanded.ts` sibling discovery is gone). Two `defineFace` calls share the face `id` and differ by `kind`; both must appear in `faces: [...]`. Ship only the compact one and the face does not vanish — the host falls back to the default entry, so a phone renders your 3-item glance layout full-screen. That is a silent downgrade, which is worse than a crash to find.
- Shared body components go in `<id>.parts.ts` as a `defineWidget`, so every internal id is namespaced under `${instanceId}__`.

See [faces.md](references/faces.md) (pathRef forms, root id, snake_case props, size-class registration) and [ux.md](references/ux.md) (ring anti-pattern, primary actions, empty states).

### Phase 6 — Typecheck, then prove it runs

1. `task apps:typecheck` — strict (`noUncheckedIndexedAccess`, `noUnusedLocals`, …): array access is possibly-`undefined`, so handle it; remove unused imports.
2. `npx moumantai app link apps/<app-id>` against a running host (`npx moumantai dev` in another terminal), then `npx moumantai app approve <app-id>` if it requested capabilities. An app whose capabilities are not granted installs as `staged` and does nothing.
3. Open the PWA (`task pwa:dev`), land on the app, tap the primary action, ask the agent for something that hits a tool, and check both size classes.
4. Hand off with a summary covering: what was built, the migrations added, any refresh tasks, the capabilities requested, and **any secret the user must provide** (`npx moumantai auth …`, or an env var) before the app works.

## Rules

- **Enum props are the enum, never a string/null** (`body_kind: BodyKind.CANVAS`).
- **NEVER** use `as any` / `@ts-ignore` / `@ts-nocheck`, and never stub `@moumantai/app` types, to silence a gate — fix the real type.
- Relative imports inside an app carry the **`.ts`** extension (`from './schema.ts'`).
- Never author a tool whose name starts with `view_`, or one named `update_context` — the framework synthesizes both (`view_<faceId>` per steerable face; `update_context` for any app with a `context` schema). `defineTool` throws on either.
- The framework's chat FAB owns the bottom-right corner: a face's primary action is a chip at the top of the column, never `scaffold.fab`.
- If a gate fails **3 times in a row on the same target**, STOP retrying — end your turn with a clear explanation and ask the user for guidance.

## Reference index

Load a reference **before** you start the phase it covers.

- [app-structure.md](references/app-structure.md) — load before Phase 2. Directory tree, `package.json#moumantai`, `export default defineApp`, imports whitelist, the `.ts` extension rule.
- [schema.md](references/schema.md) — load before Phase 3. Drizzle + `id()`/`timestamps()`, the `migrate-gen` flow.
- [tools.md](references/tools.md) — load before Phase 4. Zod `input`, `execute(ctx, args)`, the return shape, `invocation`, Drizzle idioms.
- [faces.md](references/faces.md) — load before Phase 5. `pathRef`'s two forms, root id, snake_case prop keys, per-variant registration, size-class dispatch.
- [ux.md](references/ux.md) — load before designing any face. 2D-pager implications, primary actions, empty states, the ring pattern, resolver-side formatting, watch-vs-phone discipline.
- [design-doc-rubric.md](references/design-doc-rubric.md) — load before Phase 1. Required sections and the worked example.
- [component-catalog.md](references/component-catalog.md) — load when picking components. Every builder with its signature and device support. The generated references of record are `shared/protocol/design-system/authoring.md` (author-facing) and `packages/app-sdk/src/ui/generated/`.
- [external-data-apps.md](references/external-data-apps.md) — load before Phase 1 when the design uses third-party APIs, hardware sensors, or any upstream system. The 3 rules (cache-as-DB, resolvers never block, coherence guarantee), the 3-tier data model, and `defineRefreshTask` / `ctx.http` / `ctx.cacheAsset` / `ctx.staleness`.
