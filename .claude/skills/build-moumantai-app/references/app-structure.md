# App structure

Where files go and how the platform finds them. Naming rules are in SKILL.md's pinned table. What enforces them: `defineTool` / `defineFace` at module evaluation, `packages/runtime/src/install/manifest.ts` + `install/validate.ts` at install, and `task apps:typecheck` for everything static.

An app is an **npm package**. The author touches nothing outside it: no host file, no composition fragment, no registry entry. Installing it (`moumantai app install <path|spec>` / `moumantai app link <path>`) is what creates its host row.

## Directory tree

```
<app-id>/
  design.md                          # Phase-1 design doc (committed)
  package.json                       # npm identity + the `moumantai` manifest
  index.ts                           # `export default defineApp({ … })`
  schema.ts                          # Drizzle tables
  drizzle/                           # generated migrations (committed)
    0000_<adjective>_<noun>.sql
    meta/_journal.json
    meta/0000_snapshot.json
  tools/
    <verb-noun>.ts                   # kebab-case filename; snake_case tool name inside
  faces/
    <face-id>/
      <face-id>.compact.ts           # compact variant (≤240dp); mandatory
      <face-id>.expanded.ts          # expanded variant (>240dp); mandatory
      <face-id>.resolve.ts           # shared resolver — imported by every variant
      <face-id>.parts.ts             # shared components — optional
```

Per-face subdir keeps one face's files together. This is the supported layout.

## The manifest (`package.json#moumantai`)

The only thing the installer reads before anything is built or imported. Validated by `packages/runtime/src/install/manifest.ts`; a malformed field is refused by name.

```json
{
  "name": "@moumantai-apps/spend-tracker",
  "version": "0.1.0",
  "license": "MIT",
  "type": "module",
  "moumantai": {
    "id": "spend-tracker",
    "displayName": "Spend Tracker",
    "description": "Track daily expenses",
    "icon": "account_balance_wallet",
    "color": "#00897B",
    "entry": "./index.ts",
    "capabilities": [],
    "sdk": "^0.2.0",
    "settingsVersion": 0
  },
  "scripts": { "migrate-gen": "moumantai app migrate-gen ." },
  "dependencies": {
    "@moumantai/app": "^0.2.0",
    "drizzle-orm": "^0.45.2",
    "zod": "^4.3.6"
  },
  "devDependencies": { "drizzle-kit": "^0.31.10", "typescript": "^5.6.0" }
}
```

- `id` — `kebab-case`; the wire app id, and the row id (`mmt-app-<id>`).
- `icon` — a [Material Symbols](https://fonts.google.com/icons) NAME (`account_balance_wallet`), the wire contract. Never a file path or an emoji.
- `capabilities` — the only way an app asks for anything from the agent world. Closed set: `http`, `assets`, `credentials`, `notifications`, `background`. An app that requests one lands in `staged` until the user grants it (`moumantai app approve <id>`).
- `sdk` — the `@moumantai/app` semver range this app was written against. Required, and gated at install and again when the app's row mounts (`sdkRangeAdmits`, `packages/runtime/src/app/sdk-range.ts`).
- `settingsVersion` — bump when persisted settings need re-reading.
- `drizzle-kit` is the **app's** devDependency: it runs at authoring time only (`npm run migrate-gen`), so the app pins its own version rather than inheriting the host's.

There is no `manifest.ts` and no `AppManifest` type any more; `version` is npm's.

## The entry (`index.ts`)

Default-export one `defineApp({ … })` call. No factory function, no `manifest`, no `migrationsFolder`, no `__dirname` — migrations are read from the package's own `drizzle/` directory.

```ts
import { defineApp } from '@moumantai/app'
import * as schema from './schema.ts'

import addExpense from './tools/add-expense.ts'
import summaryCompact from './faces/summary/summary.compact.ts'
import summaryExpanded from './faces/summary/summary.expanded.ts'

export default defineApp({
  schema,
  tools: [addExpense],
  faces: [summaryCompact, summaryExpanded],
  skill: 'You manage expense tracking. Users can add, view, and delete expenses.',
})
```

Optional fields: `settings` (a zod schema for the app's own knobs — v1's `config`), `context` (the LLM-visible preference slice, steered by the synthesized `update_context` tool), `kv`, `secrets`, `refreshTasks`, `upstream: { maxRequestsPerMinute }`.

## Registering size variants

**Both variants of a face are entries in the same `faces` array**, sharing one `id` and differing by `kind: 'compact' | 'expanded'`. An app is built into ONE artifact, so there is no directory for the host to scan — listing only the compact file means phones render the compact layout.

```ts
faces: [
  summaryCompact,    // defineFace({ id: 'summary', kind: 'compact',  … })
  summaryExpanded,   // defineFace({ id: 'summary', kind: 'expanded', … })
]
```

Declare `params` / `viewToolDescription` **once** in a shared module and spread them into both variants (or read them off the other variant, as `apps/scoreboard/faces/game/game.expanded.ts` does): the framework builds the `view_<faceId>` tool the model sees from a single variant, so two hand-maintained copies drift silently.

## Imports

```ts
// Core SDK
import { defineApp, defineTool, defineFace, defineWidget, defineRefreshTask,
         id, timestamps } from '@moumantai/app'
import type { AppSpec, ToolContext, ToolResult, ToolParameter,
              FaceDefinition, FaceResolve, FaceBoundRefresh,
              RefreshContext, HttpClient, StalenessRecord } from '@moumantai/app'

// UI builders
import { scaffold, topBar, BodyKind, column, row, card, box,
         text, icon, image, divider,
         button, chip, fab,
         textField, checkBox, switchToggle, slider, tabs, select, dateTimeInput,
         list, listItem,
         progressRing, progressBar, modal,
         hero, kpi, emptyState, actionRow, detailHeader, sectionHeader, statusBadge, loadMore,
         pathRef, invokeTool,
         type ComponentDef, type Action, type DynamicValue, type ModifierProps } from '@moumantai/app/ui'

// Drizzle + zod
import { sqliteTable, text as tText, integer, real, index } from 'drizzle-orm/sqlite-core'
import { sql, eq, desc, asc, and, or, sum, count, gt, lt, gte, lte } from 'drizzle-orm'
import { z } from 'zod'

// Local files — `.ts` extension
import * as schema from './schema.ts'
import addMeal from './tools/add-meal.ts'
```

Local relative imports carry the **`.ts`** extension: the artifact is bundled with esbuild, and the same extension is what `tsc --noEmit` resolves. Never import a host package (`@moumantai/runtime`, `@moumantai/dsh`, `@moumantai/device-server`) — an app has no access to the planes.

### Name collisions

- `resolve` — a face's `.resolve.ts` export. `path.resolve` is no longer needed anywhere in an app; if you do import both, alias: `import { resolve as resolveToday } from './today.resolve.ts'`.
- `text` — drizzle's column type vs `@moumantai/app/ui`'s component builder. Schema files don't render UI and face files don't declare columns, so this rarely bites — but alias if it does.

## Typing a resolver

`FaceResolve` hands every resolver `params: Record<string, unknown>` (there is no per-face param generic), so narrow once, at the top:

```ts
export const resolve: FaceResolve = ({ db, params }) => {
  const view = params as SummaryParams
  …
}
```

## Generating migrations

```sh
npm install          # brings in the app's own drizzle-kit
npm run migrate-gen  # = moumantai app migrate-gen .   (or: npx moumantai app migrate-gen <path>)
```

The `migrate-gen` script is the app's own (`apps/spend-tracker/package.json` declares `"migrate-gen": "moumantai app migrate-gen ."`) — a new app has to add it, or call the CLI with a path. drizzle-kit imports `schema.ts`, so the app's dependencies must be installed for it to run; drizzle-kit exits 0 even when it cannot resolve `@moumantai/app`, so the CLI classifies that case and **fails** rather than reporting "No schema change". Commit the new `.sql` plus the updated `drizzle/meta/` — `drizzle/meta/_journal.json` is what the installer reads. Full details in `references/schema.md`.

## Built-in vs plugin

- **Built-in**: Home, mounted by the host's own `mmt-home` row. Not an installable package.
- **Plugin**: everything else — a package, installed. What you write.

## Source of truth

- `packages/app-sdk/src/` — `defineApp`, `defineTool`, `defineFace`, `defineWidget`, `defineRefreshTask`, and the `AppSpec` shape.
- `packages/runtime/src/install/manifest.ts` — the manifest schema.
- `packages/runtime/src/install/validate.ts` — what installation refuses.
- `packages/runtime/tests/fixtures/test-app/` — the minimal app, in one directory.
- `apps/spend-tracker/` — canonical CRUD app (5 tools, 2 faces × 2 variants).
- `apps/scoreboard/` — capabilities, refresh tasks, cache-as-DB, face-bound refresh.
