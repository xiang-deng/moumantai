# Tools (`defineTool`)

Tools are LLM-callable functions that mutate or query the app's DB. One file per tool under `<app>/tools/`, default-exporting a `defineTool(...)` call.

Canonical examples:
- `apps/diet-tracker/tools/` — 6 tools covering insert/query/delete/aggregate/upsert
- `apps/spend-tracker/tools/add-expense.ts` — minimal insert-and-return, tappable from a face

## Signature

From `packages/app-sdk/src/define-tool.ts`:

```ts
defineTool({
  name: 'add_expense',                   // snake_case, verb-first; never `view_*` (reserved)
  description: 'Add a new expense entry',
  input: z.object({ … }),                // a zod schema — the whole parameter contract
  invocation: { model: true, ui: 'direct' },   // optional; defaults to { model: true, ui: 'forbidden' }
  timeoutMs: 30_000,                     // optional; omitted = the host's 120s default
  execute: async (ctx, args) => ({ result: … }),
})
```

```ts
interface ToolContext extends AppIo {
  // --- from AppIo, shared with refresh tasks -------------------------------
  db: BetterSQLite3Database                     // Drizzle instance
  kv: AppKv                                     // get / put / update / delete
  settings: Record<string, unknown>             // the app's own knobs (v1's `config`)
  context: Record<string, unknown>              // LLM-visible preferences (read-only)
  setContext(field: string, value: unknown): Promise<void>
  secrets: { get(name: string): string }        // throws if `credentials` was not granted
  http?: HttpClient                             // present iff `http` was granted
  cacheAsset?: (url: string) => Promise<string> // present iff `assets` (+ `http`) was granted
  signal: AbortSignal                           // aborted when the work is no longer wanted
  // --- only a *call* has these --------------------------------------------
  scope: string                                 // 'home' or 'app:<appId>'
  originDeviceId?: string                       // set when the call came from a UI tap
}

interface ToolResult {
  result: unknown                               // what the LLM sees
  error?: string                                // set on clean failure
  missing?: { fields: string[]; provided: Record<string, unknown> }
}
```

`execute` takes **two** arguments — the context, then the parsed args. `args` is `z.infer<typeof input>`, so it is fully typed: no `Record<string, unknown>`, no `as` casts. The framework `safeParse`s with your schema *before* the body sees anything, so a model that guessed the shape gets a correction rather than the app getting raw input.

> **`ToolParameter` is not the tool-input vocabulary.** It still exists in
> `packages/app-sdk/src/types.ts` — "Primitive param vocabulary retained for face
> view-state (not tool inputs)" — as `{ type: 'string' | 'number' | 'boolean',
> required?, description? }`, and it types `defineFace({ params })`. A tool's
> inputs are always zod. Don't let the shared word "param" collapse the two.

## Critical rules — canonical home for these

### `input` is zod, and the schema is the validation

Anything you would have hand-checked at the top of `execute` belongs in the schema instead: enums, ranges, integer-ness, ISO-date shapes, non-empty strings.

```ts
input: z.object({
  title: z.string().trim().min(1).describe('Short task description'),
  priority: z.enum(['low', 'medium', 'high']).optional().describe("default 'medium'"),
  due_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe("ISO 'YYYY-MM-DD'"),
  limit: z.number().int().positive().optional().describe('Max rows (default 20)'),
}),
```

Two things read this schema, which is why it is worth writing precisely:

- the **model** gets a JSON Schema projection (`zodToJsonSchema`) — types, enums, `.describe()` text. Note what does *not* survive: pure **value** refinements (`min`, `max`, `pattern`, `format`, `length`) are dropped, because DSH's tool registry enforces a small subset and a constraint nobody enforces is worse than none. Your zod still rejects a bad value at call time; the model just never sees the bound, so put anything it must know in `.describe()`.
- a **device** that taps the tool with values missing gets `missing_inputs` plus this schema, and builds an input sheet from it without spending a token.

Structural keywords the subset cannot express — `z.intersection`, `$ref`, `prefixItems`, a schema-valued `additionalProperties` — are deliberately left in so `moumantai app install` **refuses the app and names the tool**, rather than telling the model it may send anything. Nested objects and arrays do project, but keep them shallow: a device cannot render a sheet for anything deep.

### `invocation` decides who may call it

- `model: true` (default) — the LLM sees the tool. `model: false` hides it.
- `ui: 'direct'` — a face may wire a control straight to it (`invokeTool('add_task')`). **Required**: installation refuses an app whose face action names a tool that is not `ui: 'direct'`.
- `ui: 'agent'` — the tap goes through the agent rather than running directly.
- `ui: 'forbidden'` (default) — taps are refused; the tool is model-only.

Declare `ui: 'direct'` only for tools a face actually taps.

### Return shape

- Success: `return { result: <serializable> }` — `result` is what the LLM reads next.
- Handled failure: `return { result: null, error: 'Expense "xyz" not found' }` — the LLM sees the error.
- `missing`: `return { result: null, missing: { fields: ['amount'], provided: { … } } }` — "I need these values from the user." This is the **UI-action** path; on a model call it becomes a failure telling the model to ask and call again. You rarely write it by hand: leaving a field required in `input` and letting a tap arrive empty produces `missing_inputs` for free, which is why spend-tracker wires its "Add expense" chip at the real mutation tool with no args.
- Throwing is caught and surfaced as a generic error; prefer `{ error }`.

### `timeoutMs` is a promise you make

It is a **cooperative** deadline; omitted means the host's 120-second default. Declaring it asserts the body observes `ctx.signal` — the host arms the deadline on that signal and reports expiry as a tool error, but it cannot interrupt code that ignores it. So pass `ctx.signal` into `ctx.http.fetch(url, { signal: ctx.signal })` and check it around long loops.

### Capability facades are optional fields

`ctx.http` / `ctx.cacheAsset` are absent unless the manifest requested the capability **and** the user granted it (`moumantai app approve <id>`). Guard, and fail readably:

```ts
if (!ctx.http || !ctx.cacheAsset) {
  return { result: null, error: 'http/assets capability not granted for this app.' }
}
```

`ctx.secrets.get(name)` is different: always present, but **throws** when `credentials` was not granted or a declared secret has no value behind it.

### Naming

Tools are `snake_case`, verb-first: `add_meal`, `delete_meal`, `query_meals`, `daily_summary`. The LLM fires them by name; keep names obvious. `view_` is reserved — the framework synthesizes a `view_<faceId>` tool for **every** face (that call is how the model puts the user on a screen at all; a face's declared `params` are what make it take arguments). `loadSpec` throws on any app tool whose name starts with `view_`.

## Drizzle patterns

```ts
// insert + return
ctx.db.insert(meals).values({…}).returning().all()

// single select
ctx.db.select().from(meals).where(eq(meals.id, args.id)).get()

// filtered list with optional where
let q = ctx.db.select().from(meals).orderBy(desc(meals.eaten_at)).$dynamic()
if (args.meal_type) q = q.where(eq(meals.meal_type, args.meal_type))
q.all()

// aggregate
ctx.db.select({ total: sum(meals.calories), count: count() }).from(meals).get()

// delete with not-found error
const row = ctx.db.select().from(meals).where(eq(meals.id, args.id)).get()
if (!row) return { result: null, error: `Meal ${args.id} not found` }
ctx.db.delete(meals).where(eq(meals.id, args.id)).run()
```

Drizzle's better-sqlite3 calls are synchronous (`.get()` / `.all()` / `.run()`) even inside an `async execute`. For group-by, multi-join, or `sql\`...\``-based idioms read `apps/diet-tracker/tools/daily-summary.ts` — it covers day-bucketing via `substr(eaten_at, 1, 10)`. Multi-table deletes go child-first: foreign keys are enforced (`references/schema.md`).

## One tool per file

One `defineTool({…})` default-exported per file. `index.ts` imports each tool explicitly and lists them in `tools: [...]`. Keeps tests and reviews scoped.

## Source of truth

- `packages/app-sdk/src/define-tool.ts` — `defineTool`, `ToolDefinition`, `ToolContext`, `ToolResult`, `ToolInvocation`.
- `packages/app-sdk/src/app-io.ts` — `AppIo`; why tool, refresh and resolver contexts differ only by what a *call* has.
- `packages/app-sdk/src/types.ts` — `ToolParameter` (the FACE view-state vocabulary).
- `packages/app-sdk/src/zod-json-schema.ts` — which zod keywords reach the model and which refuse the install.
- `packages/dsh/src/tool-adapter.ts` — argument parsing, `{ error }` / `{ missing }` outcome mapping.
- `packages/runtime/src/install/validate.ts` — what installation refuses: a reserved `view_` name, duplicate names, an unrepresentable input schema, a face action naming a non-`ui: 'direct'` tool.
- `apps/todo/tools/add-task.ts` (zod replaces hand validation), `apps/scoreboard/tools/refresh-scoreboard.ts` (capability-guarded).
