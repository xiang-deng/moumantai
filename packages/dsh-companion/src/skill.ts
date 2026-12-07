/**
 * `mmt-companion-skill` — registers the `build-moumantai-app` skill into DSH's
 * global `ctx.skills` registry so any DSH Desktop / Web coding session natively
 * knows how to scaffold, build, preview, and update Moumantai mini-apps.
 */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-skill'

export const name = 'mmt-companion-skill'
export const inject = ['skills']

const BUILD_SKILL_CONTENT = `# Build & Revise Moumantai Mini-Apps (v2 SDK)

You are creating or revising a **Moumantai mini-app** — a small TypeScript package that runs inside the user's Moumantai host and projects native faces onto **DSH Desktop/Web, PWA, Android Phone, Wear OS Watch, Rokid Glasses, and ESP32 displays**.

## Mental Model
- **Schema owns state**: Drizzle SQLite tables in \`schema.ts\` + SQL migrations in \`drizzle/\`.
- **Tools mutate**: \`defineTool\` with Zod inputs — both UI taps (\`invocation: { model: true, ui: 'direct' }\`) and the mini-app's own scoped chat agent call the exact same tool boundary.
- **Faces read**: \`defineFace\` resolvers query \`ctx.db\` (Drizzle better-sqlite3 sync API: \`.all()\`, \`.get()\`, \`.run()\`) and return JSON data; declarative components from \`@moumantai/app/ui\` bind to that data via \`pathRef('/...')\` and \`pathRef('$.field')\`.
- **Two size classes are first-class** — register BOTH an \`expanded\` face (Phone/PWA/Desktop/320dp HMI) and a \`compact\` face (Wear OS Watch & Rokid Glasses HUD) with the same \`id\` and \`position\` in \`defineApp({ faces: [...] })\`:
  - \`kind: 'expanded'\`: TopBar, cards, lists, chips, forms.
  - \`kind: 'compact'\`: No TopBar; glanceable KPI / progress ring / stacked list items + 1–2 quick actions tailored for a round watch screen or monochrome Rokid Glasses HUD. Do not rely on \`image\`, \`modal\`, \`textField\`, \`slider\`, or \`select\` on \`compact\` (host device filtering drops them on \`DeviceClass.GLASS\`), and prefer vertical stacked \`listItem\` rows over horizontal pill rows for long choice labels.

## Exact Package Layout
\`\`\`
<app-id>/
  package.json
  index.ts
  schema.ts
  drizzle/
    0000_init.sql
    meta/
      _journal.json
\`\`\`

### 1. \`package.json\` (EXACT manifest shape)
\`\`\`json
{
  "name": "@moumantai-apps/<app-id>",
  "version": "0.1.0",
  "description": "Short description",
  "license": "MIT",
  "type": "module",
  "moumantai": {
    "id": "<app-id>",
    "displayName": "Display Name",
    "description": "Short description",
    "icon": "water_drop",
    "color": "#0288D1",
    "entry": "./index.ts",
    "capabilities": [],
    "sdk": "^0.2.0",
    "settingsVersion": 0
  },
  "dependencies": {
    "@moumantai/app": "^0.2.0",
    "drizzle-orm": "^0.45.2",
    "zod": "^4.3.6"
  }
}
\`\`\`
Rules:
- \`moumantai.id\`: kebab-case (\`/^[a-z0-9]+(-[a-z0-9]+)*$/\`), never \`home\`.
- \`moumantai.icon\`: Material Symbols Rounded snake_case name (e.g. \`water_drop\`, \`checklist\`, \`account_balance_wallet\`, \`local_cafe\`, \`fitness_center\`).
- \`moumantai.color\`: Material 3 brand seed hex (e.g. \`#0288D1\`, \`#00897B\`, \`#6750A4\`).
- \`moumantai.capabilities\`: \`[]\` unless external network (\`"http"\`) is truly required.

### 2. \`schema.ts\` (Drizzle SQLite)
\`\`\`ts
import { sqliteTable, integer, text } from 'drizzle-orm/sqlite-core'
import { id, timestamps } from '@moumantai/app'

export const logs = sqliteTable('logs', {
  ...id(),
  amount: integer('amount').notNull(),
  note: text('note'),
  ...timestamps(),
})
\`\`\`
\`...id()\` creates \`id TEXT PRIMARY KEY\`; \`...timestamps()\` creates \`created_at TEXT NOT NULL\` and \`updated_at TEXT NOT NULL\`.

### 3. \`drizzle/0000_init.sql\` + \`drizzle/meta/_journal.json\`
For every table in \`schema.ts\`, create the matching SQL migration in \`drizzle/\` and register it in \`drizzle/meta/_journal.json\`:
\`\`\`sql
CREATE TABLE \`logs\` (
  \`id\` text PRIMARY KEY NOT NULL,
  \`amount\` integer NOT NULL,
  \`note\` text,
  \`created_at\` text DEFAULT (CURRENT_TIMESTAMP) NOT NULL,
  \`updated_at\` text DEFAULT (CURRENT_TIMESTAMP) NOT NULL
);
\`\`\`
\`\`\`json
{
  "version": "7",
  "dialect": "sqlite",
  "entries": [
    {
      "idx": 0,
      "version": "6",
      "when": 1776047475088,
      "tag": "0000_init",
      "breakpoints": true
    }
  ]
}
\`\`\`
When revising a schema later, NEVER edit an already-applied \`.sql\` file — append a new numbered migration (e.g. \`0001_add_goal.sql\` with \`ALTER TABLE ...\`) and add a new entry (\`idx: 1\`, \`tag: "0001_add_goal"\`) to \`drizzle/meta/_journal.json\`.

### 4. \`index.ts\` (Tools + Expanded/Compact Faces + \`defineApp\`)
\`\`\`ts
import { z } from 'zod'
import { desc } from 'drizzle-orm'
import { defineApp, defineFace, defineTool } from '@moumantai/app'
import {
  scaffold, topBar, column, row, card, text, button, chip,
  list, listItem, kpi, progressRing, emptyState, invokeTool, pathRef,
} from '@moumantai/app/ui'
import * as schema from './schema.ts'

const addGlass = defineTool({
  name: 'add_glass',
  description: 'Log water intake in ml',
  invocation: { model: true, ui: 'direct' },
  input: z.object({
    amount: z.number().int().positive().describe('Amount in ml'),
    note: z.string().optional().describe('Optional note'),
  }),
  execute: async (ctx, args) => {
    const inserted = ctx.db.insert(schema.logs).values({
      amount: args.amount,
      note: args.note ?? null,
    }).returning().all()
    return { result: { ok: true, id: inserted[0]!.id, amount: args.amount } }
  },
})

const resolveMain = (ctx: { db: any }) => {
  const rows = ctx.db.select().from(schema.logs).orderBy(desc(schema.logs.createdAt)).limit(20).all()
  const total = rows.reduce((sum: number, r: any) => sum + Number(r.amount || 0), 0)
  return {
    total,
    total_display: \`\${total} ml\`,
    goal: 2000,
    is_empty: rows.length === 0,
    entries: rows.map((r: any) => ({
      id: r.id,
      amount_display: \`+\${r.amount} ml\`,
      note: r.note || 'Water',
    })),
  }
}

const mainExpanded = defineFace({
  id: 'main',
  label: 'Today',
  position: 0,
  kind: 'expanded',
  viewToolDescription: 'Show daily hydration progress and recent logs.',
  resolve: resolveMain,
  components: [
    scaffold('root', { top_bar: 'top', body: 'content' }),
    topBar('top', 'Water Tracker'),
    column('content', ['quick_add', 'summary_kpi', 'entries_list', 'empty_msg'], { spacing: 16, padding: 16 }),
    row('quick_add', ['add_250', 'add_500'], { spacing: 8 }),
    button('add_250', '+250 ml', { action: invokeTool('add_glass', { amount: 250 }), emphasis: 'primary' }),
    button('add_500', '+500 ml', { action: invokeTool('add_glass', { amount: 500 }) }),
    ...kpi('summary_kpi', pathRef('/total_display'), 'drank today'),
    list('entries_list', '/entries', 'entry_row'),
    listItem('entry_row', pathRef('$.note'), { supporting: pathRef('$.amount_display') }),
    ...emptyState('empty_msg', 'No water logged yet', { visible: pathRef('/is_empty') }),
  ],
})

const mainCompact = defineFace({
  id: 'main',
  label: 'Today',
  position: 0,
  kind: 'compact',
  viewToolDescription: 'Show compact watch hydration glance.',
  resolve: resolveMain,
  components: [
    scaffold('root', { body: 'content' }),
    column('content', ['add_250', 'ring'], { spacing: 10 }),
    chip('add_250', '+250 ml', { action: invokeTool('add_glass', { amount: 250 }), tone: 'accent' }),
    progressRing('ring', pathRef('/total'), 2000, { label: pathRef('/total_display'), sublabel: 'of 2000 ml' }),
  ],
})

export default defineApp({
  schema,
  tools: [addGlass],
  faces: [mainExpanded, mainCompact],
  skill: 'You help the user track daily water intake. Call add_glass when they mention drinking water.',
})
\`\`\`

### Critical Authoring Constraints
- **Tool names**: verb-first \`snake_case\`, never \`view_*\` or \`update_context\`.
- **Component ids**: stable \`snake_case\`. Every component referenced in \`action: invokeTool('...')\` MUST target a tool with \`invocation: { model: true, ui: 'direct' }\` (or \`ui: 'direct'\`).
- **Builder signatures**: \`progressBar(id, value, max, options?)\` and \`progressRing(id, value, max, options?)\` take numeric \`max\` as the **3rd positional argument** (NOT inside \`options\`); \`progressBar\` options accept \`{ label, color }\` and \`progressRing\` options accept \`{ label, sublabel, color, size }\`.
- **Synchronous \`resolve\` & Drizzle**: \`defineFace({ resolve })\` MUST be a **synchronous** function (NEVER \`async\` — an \`async\` resolver returns a \`Promise\` which sanitizes to empty \`{}\`!). \`ctx.db\` uses synchronous \`better-sqlite3\`; always end queries with \`.all()\`, \`.get()\`, or \`.run()\`.
- **No \`node_modules\` install required inside a new app folder**: \`moumantai_link_app\` links the folder into the DSH profile and bundles it with the host's \`@moumantai/app\`, \`drizzle-orm\`, and \`zod\`.

## Live Authoring & Revision Workflow in DSH Desktop / Web
1. Call \`moumantai_list_apps\` to inspect installed mini-apps and their \`packageDir\` paths.
2. **Create**: write the new mini-app directory (e.g. inside the current workspace) following the exact layout above.
   **Revise**: read the existing files at \`packageDir\`, apply your edits (appending a new SQL migration if \`schema.ts\` changed).
3. Call \`moumantai_link_app\` with the absolute \`dir\` path — this builds, validates, migrates (safely on a copy when updating), and live-reloads the app across Desktop, PWA, Phone, Watch, Rokid Glasses, and ESP32.
4. If the app requested capabilities and landed in \`staged\`, explain them and only call \`moumantai_approve_app\` with user confirmation.
5. Call \`moumantai_inspect_face\` for the app to confirm both \`expanded\` and \`compact\` faces resolve cleanly with valid data and non-zero component counts.
6. Tell the user they can open the **Mini-Apps** panel or the **Moumantai Preview** tab in the Right Sidebar to use it live.`

export function apply(ctx: Context): void {
  ctx.effect(
    () =>
      ctx.skills.register({
        name: 'build-moumantai-app',
        description:
          'Create, edit, link, and preview Moumantai cross-device mini-apps (Desktop, PWA, Android Phone, Wear OS Watch, Rokid Glasses, ESP32) with Drizzle SQLite schemas, typed tools, and compact/expanded SDUI faces.',
        whenToUse:
          'Use whenever the user asks to create, scaffold, modify, debug, or inspect a Moumantai mini-app or personal app for their phone, watch, smart glasses, browser, or desk display.',
        source: 'bundled',
        invocation: { modelInvocable: true, userInvocable: true },
        content: BUILD_SKILL_CONTENT,
      }),
    'mmt-companion:build-moumantai-app-skill',
  )
}
