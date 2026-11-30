# Regression canaries

Short prompts and expected skill responses. Before shipping a skill edit, verify every canary is still correctly addressed by the current SKILL.md / references.

Entries marked **[v1-era]** describe a platform behaviour that no longer exists. They are kept so historical ids stay stable and so a future reader can tell "we decided against this" from "this was never considered" — do not treat their guidance as current.

## Format

```
### C-YYYY-MM-DD-N — one-line description

Scenario: <what triggered the fix>
Category: A | B | C | D (from taxonomy)
Expected skill guidance: <what the skill should say>
Verified in: SKILL.md § <section> | references/<file>.md
```

## Seeded canaries (pre-eval baseline)

### C-2026-04-16-1 — Scalar-only params are a FACE rule, not a tool rule

Scenario: An LLM author invented `{type: 'array'}` for a tool that takes a list of tags.
Category: A (skill-omission in v0)
Expected skill guidance: Two vocabularies; don't conflate them. A **tool's** `input` is a Zod schema — arrays and nested objects DO project to the model's JSON Schema, but keep them shallow (a device builds its input sheet from the same schema), and pure value refinements (`min`/`regex`/`format`) are dropped from the projection, so anything the model must know goes in `.describe()`. A **face's** `params` uses `ToolParameter`, which really is `'string' | 'number' | 'boolean'` only.
Verified in: references/tools.md § "input is zod" + the `ToolParameter` callout; references/faces.md § "Parameterized faces"; packages/app-sdk/src/types.ts; packages/app-sdk/src/zod-json-schema.ts.

### C-2026-04-16-2 — Root component id must be "root"

Scenario: Author created `scaffold('main', ...)` on a face and the renderer silently showed nothing.
Category: A
Expected skill guidance: "The root component id MUST be `\"root\"` literally, and its component must be a Scaffold or a Column." In v2 this is an *error*, not a silent blank: face validation emits `missing-root` and the app refuses to install.
Verified in: SKILL.md § Phase 5; references/faces.md § Critical rules 1; packages/app-sdk/src/face-validation.ts.

### C-2026-04-16-3 — pathRef has two forms

Scenario: Author used `pathRef('/expense.amount')` inside a list item template; nothing rendered.
Category: A
Expected skill guidance: "Absolute `/a/b` resolves against resolver output; `$.field` inside a list item template resolves against the current row. Mixing them = empty render."
Verified in: SKILL.md § Phase 5; references/faces.md § Critical rules 4; packages/app-sdk/src/ui/common.ts (`pathRef`).

### C-2026-04-16-4 — Migration SQL must be committed

Scenario: `apps/<id>/drizzle/` was gitignored; a fresh clone booted the app with no tables.
Category: C (clear instruction, author ignored it)
Expected skill guidance: "Commit the app package's `drizzle/*.sql` **and** `drizzle/meta/` after running `moumantai app migrate-gen` — `drizzle/meta/_journal.json` is the file the installer reads. Missing migrations = no tables."
Verified in: SKILL.md § Phase 3; references/schema.md § "Migration generation"; references/app-structure.md § "Generating migrations".

### C-2026-04-16-5 — Local imports carry an extension — `.ts` in v2

Scenario: An extensionless local import (`from './schema'`) failed to resolve.
Category: A
Expected skill guidance: Relative imports inside an app carry the **`.ts`** extension — `from './schema.ts'`, `from './tools/add-meal.ts'`. The artifact is bundled with esbuild and `tsc --noEmit` resolves the same extension. (The v1 answer was `.js`, and the file it named — `./manifest` — no longer exists at all: the manifest is `package.json#moumantai`.)
Verified in: SKILL.md § Rules; references/app-structure.md § Imports; apps/spend-tracker/index.ts.

### C-2026-04-16-6 — `skill:` field on the app spec

Scenario: Generated apps omitted the `skill:` field; the LLM lacked domain hints and made wrong tool choices.
Category: A
Expected skill guidance: "Every app sets `skill:` on `defineApp` — one or two sentences of domain context, including which tool answers which kind of question."
Verified in: templates/index.ts.tmpl; references/app-structure.md § "The entry (index.ts)"; apps/spend-tracker/index.ts, apps/scoreboard/index.ts.

### C-2026-04-16-7 — `migrate-gen` needs the package path, and exit 0 is not success

Scenario (v1): the author ran `npm run db:generate` with no argument; the wrapper defaulted to spend-tracker's hard-coded config and printed "No schema changes" with zero files written for the new app.
Category: A (skill told the author to run a command that didn't work)
Expected skill guidance: v2 replaced that wrapper. Run `npx moumantai app migrate-gen <package-path>` (or `npm run migrate-gen` from inside the package). The surviving trap has a new form: **drizzle-kit exits 0 when it cannot load the schema module at all**, so "it worked" and "it never looked" share a status. The CLI now classifies the output and fails on `module-not-found` / `compile-error` / a silent run — only drizzle-kit's own "No schema changes" line means unchanged. On `module-not-found`, run `npm install` in the app package.
Verified in: SKILL.md § Phase 3; references/schema.md § "Migration generation"; packages/app-tools/src/migrate-gen.ts (`classifyMigrateGen`); packages/cli/src/commands/migrate-gen.ts (`failureLines`).

### C-2026-04-16-8 — Schema placeholder must be deleted

Scenario: Scaffolded `schema.ts` includes an `<app_id>_placeholder` table for compilability. Author added their tables without deleting it; the generated migration included the placeholder.
Category: A
Expected skill guidance: SKILL.md Phase 3 says write "your real tables"; the template carries a loud REPLACE/DELETE comment.
Verified in: SKILL.md § Phase 3; templates/schema.ts.tmpl (lines 6–7 and the DELETE comment above the placeholder table).

### C-2026-04-16-9 — `top_bar`, `trailing_content` etc. are snake_case

Scenario: Author wrote `scaffold('root', { topBar: 'top' })`; the slot silently didn't render.
Category: A
Expected skill guidance: "Builder function names are camelCase but OPTION keys inside the options bag are snake_case: `top_bar`, `trailing_content`, `leading_icon`, `navigation_action`, `horizontal_alignment`, `body_kind`." In v2 the generated `*Options` interfaces make this a compile error, so `task apps:typecheck` catches it.
Verified in: SKILL.md § Phase 5; references/faces.md § Critical rules 2; references/component-catalog.md; packages/app-sdk/src/ui/generated/options.ts.

### C-2026-04-16-10 — **[v1-era]** Simulator default device is phone, not watch

Scenario: An E2E asserted compact-face text without first clicking the Watch button in the PWA simulator's `.app-toolbar`, so it silently matched expanded-variant text.
Category: A
Why it no longer applies: there is no simulator device-picker toolbar in the v2 PWA (no `.app-toolbar`, no `.device-panel`) and no `templates/e2e.py.tmpl`. "Did you actually check the other size class" is asserted host-side now: `real-apps.test.ts` calls `componentsFor(app, face, COMPACT)` and `…EXPANDED)` and requires both to be non-empty **and different**.
Verified in: references/testing.md § "The composition gate"; packages/runtime/tests/composition/real-apps.test.ts.

## Added in v0.3.0 (code-reviewer pass on diet-tracker r1)

### C-2026-04-16-11 — Tool success examples must show the `{ result: ... }` wrapper

Scenario: design-doc-rubric showed `Success: returns { success:true, id }` without the outer `{ result: ... }` wrapper. Author pattern-matches and writes `return { success:true, id }`; `tsc` fails because `ToolResult` requires `result`.
Category: B (rule stated, but the template-for-the-rule was misleading).
Expected skill guidance: Every Success line in the design-doc rubric shows the full `return { result: { … } }` shape, and the rubric says so explicitly. Same for FAILURE lines: `result` is required on every return, so a handled failure is `return { result: null, error: '…' }` — an `{ error }`-only object does not typecheck.
Verified in: references/design-doc-rubric.md § "Tool inventory"; references/tools.md § "Return shape"; templates/design.md.tmpl § "Tool inventory"; templates/tool.ts.tmpl.

### C-2026-04-16-12 — UTC-vs-local date flakiness in date-dependent tool tests

Scenario: `daily_summary` derives "today" from `toISOString().slice(0,10)` (UTC). A test seeds rows with `Date` objects adjusted via `setHours` (local). At 11pm UTC−5 the two diverge and the assertion fails only on some machines.
Category: B.
Expected skill guidance: Use stable ISO strings like `'2026-04-16T12:00:00.000Z'` for fixtures. Don't test day-boundary logic against `new Date()` unless the tool accepts an injected clock.
Verified in: references/testing.md § "The UTC-vs-local date trap"; apps/diet-tracker/tools/daily-summary.ts (`substr(eaten_at, 1, 10)`).

### C-2026-04-16-13 — RETRACTED, then reinstated by v2 as C-2026-04-17-1's inverse

The v0.3.0 rule "variants must be listed in `faces: [...]`" was reversed in v0.4.0 (v1's `AppEngine.register()` treated each array entry as a default, last-wins). v2 reversed it back: an app is a single esbuild bundle with no on-disk face scan, so **every size variant must be an entry in `faces`**. The current rule lives in C-2026-04-17-1. Left as a stub so historical ids stay stable.

### C-2026-04-16-14 — A mutation E2E must use a real invocation, never a DB write

Scenario: An author without an LLM API key wrote an E2E that directly mutated the DB from the test to "prove" the face updates. That proves nothing about the tool path or the broadcast.
Category: B.
Expected skill guidance: Never simulate the mutation. The v1 fallback ("explicitly SKIP when there's no LLM key") is obsolete — the v2 E2E ships a mock model (`@moumantai/dsh-test-llm`, one scripted reply from `harness/e2e.patch.yml`), so a real invocation is always available: tap a `ui: 'direct'` control and complete the `missing_inputs` sheet, or send the chat turn the patched model answers.
Verified in: references/testing.md § "Writing an E2E case"; clients/pwa/tests/e2e/core-loop.spec.ts (the missing-inputs / filled-sheet pair).

### C-2026-04-16-15 — Tool filenames are kebab-case, tool `name` values are snake_case

Scenario: The directory tree in app-structure.md showed `<verb_noun>.ts` (snake filename) while the canonical spend-tracker uses `add-expense.ts` (kebab). The author pattern-matches the example but the doc said otherwise.
Category: C (documentation inconsistency).
Expected skill guidance: Tree shows `<verb-noun>.ts` (kebab); tool names inside are snake_case. The two are intentionally different namespaces.
Verified in: references/app-structure.md § "Directory tree"; SKILL.md § "Pinned naming conventions"; apps/spend-tracker/tools/.

## Added in v0.4.0 (user feedback: multi-face + organization)

### C-2026-04-17-1 — Register EVERY size variant in the `faces` array

Scenario (v1): the author pushed both `summaryFace` and `summaryFaceExpanded` into `faces: [...]`; `AppEngine.register()` treated each entry as a default (last-wins) and watches got the phone variant. The v0.4.0 fix — "register the default only, `scanSupplementalFaces` auto-loads the rest" — is **wrong in v2 and is the single most important correction in this skill.**
Category: A (the skill has now had the rule wrong in both directions; this is the current one).
Expected skill guidance: A v2 artifact is one esbuild bundle. Nothing scans a directory, nothing auto-loads a `.expanded.ts`. Every size variant is its own `defineFace` entry sharing the face `id` and differing by `kind`, and every one must be imported and listed in `faces: [...]`. `registerFaces` registers kind-less entries first, then variants; the **first** entry seen for an id becomes the `default`, and `selectForSize` returns `variants[sizeClass] ?? default` — so an app listing only the compact entry renders the **watch layout on phones**. Keep `params` / `label` / `position` / `viewToolDescription` in one shared module both variants spread, because `view_<faceId>` is built from that single default entry.
Verified in: SKILL.md § Phase 5; references/faces.md § "CRITICAL: register EVERY size variant in `faces`" + § "Size-class dispatch"; references/app-structure.md § "Registering size variants"; packages/runtime/src/faces/face-loader.ts; apps/spend-tracker/index.ts.

### C-2026-04-17-2 — Per-face subdirectory organization

Scenario: Apps with 3+ faces and 4 files per face (up to 16 files in one flat `faces/` directory) become unreadable; naming prefixes help only up to a point.
Category: A (convention gap).
Expected skill guidance: Each face gets its own subdirectory — `faces/<face-id>/<face-id>.{compact,expanded,resolve,parts}.ts`. In v2 the filenames are purely a human convention (nothing scans them), so it is held by the docs, templates and shipped apps rather than by a loader. `scaffold.sh face <app-id> <face-id> "<Label>"` generates one.
Verified in: references/app-structure.md § "Directory tree"; references/faces.md § "Four files per face, one subdirectory"; scripts/scaffold.sh (`face` subcommand); templates/face.{compact,expanded,resolve,parts}.ts.tmpl; every app under apps/.

### C-2026-04-17-3 — Multi-face by default

Scenario: Author generates a single "summary" face because that's what the rubric example shows. A real app has 2–4 faces (Today / History / Goals). The skill's framing implicitly taught the opposite.
Category: A (framing gap).
Expected skill guidance: SKILL.md "Think in faces" explains 2D pager navigation; the rubric's worked example is a 3-face diet-tracker. A single-face app is rare enough to warrant explicit justification.
Verified in: SKILL.md § "Think in faces"; references/design-doc-rubric.md § "Face inventory" + worked example; references/ux.md § "Navigation model"; apps/todo/design.md (3 faces), apps/scoreboard/design.md (3 faces).

### C-2026-04-17-4 — App-quality prose (primary action, empty state, size-class thinking)

Scenario: Generated apps pass every gate but feel anemic — no empty state, no primary action, "summary" as a face id/label, and a watch variant that is a shrunk phone.
Category: A.
Expected skill guidance: references/ux.md covers navigation, empty states, primary-action patterns per face, resolver-side formatting, user-facing labels ("Today" not "summary"), and the "three questions before shipping a face".
Verified in: references/ux.md.

## Added 2026-06-19 (World Cup edit-agent episode)

### C-2026-06-19-1 — Cache prune must delete children before parents (FK is enforced)

Scenario: A scoreboard refresh task pruned `cache_games` (parent) before `cache_game_detail` (child). schema.md claimed FK pragmas weren't enforced, so the author deleted parent-first. Dormant until rows aged past the retention window; then every tick threw `FOREIGN KEY constraint failed` at the top of the refresh, silently freezing the whole cache (all leagues, not just the new one).
Category: B (the doc claim "FK not enforced" was wrong and dictated the delete order).
Expected skill guidance: The per-app DB enforces foreign keys — better-sqlite3 compiles SQLite with `SQLITE_DEFAULT_FOREIGN_KEYS=1`, so every connection opens with the pragma ON. Any multi-table delete removes children before parents. schema.md states FK is ON, names the reason, and shows the child-first cache-prune pattern.
Verified in: references/schema.md § "Foreign keys"; references/external-data-apps.md § "Cache hygiene"; apps/scoreboard/refresh-tasks/refresh-games.ts (`pruneOldGames`); node_modules/better-sqlite3/deps/defines.gypi.

### C-2026-06-19-2 — Date bucketing is a product bug, not just a test flake

Scenario: A sports app stored each game's day as `startTime.toISOString().slice(0,10)` (UTC) and the resolver filtered "today" in UTC. Evening North-American kickoffs (after 00:00 UTC) bucketed to the next day and dropped off the "today" tab — a user-visible wrong-day bug, distinct from the CI flakiness in C-2026-04-16-12.
Category: B (the rubric template `date: (UTC)` taught the trap).
Expected skill guidance: Bucket "what day does this record belong to" in the app's display timezone, with the SAME tz at write and read; if upstream groups by a fixed calendar (e.g. ESPN US-Eastern match-day), bucket by that, not UTC. Verify against real upstream data before coding.
Verified in: references/external-data-apps.md § "date bucketing"; references/design-doc-rubric.md (the `date` field comment in the Face inventory example); references/testing.md § "The UTC-vs-local date trap".

### C-2026-06-19-3 — Anchor changes to the real implementation; verify external contracts

Scenario: Asked to add a new league, the edit-agent coded against an assumed upstream API shape/slug and an assumed file-naming rule instead of verifying reality — it had no web access to check the actual ESPN contract, and it renamed tool files to satisfy a validator whose demand contradicted the documented kebab convention.
Category: A (skill-omission: no rule to anchor a change to the real implementation; no web tool to verify external contracts).
Expected skill guidance: Before coding, read the actual code/contract you depend on; for upstream APIs use `WebFetch`/`WebSearch` to confirm endpoint/slug, response shape, and edge cases. Code is truth — if a tool or a gate contradicts the documented convention or the canonical apps, STOP and flag it rather than contorting code to satisfy it.
Verified in: edit-moumantai-app/SKILL.md § "Core rule — anchor every change to the real implementation"; build-moumantai-app/SKILL.md § intro ("Anchor to real contracts, don't assume"); references/external-data-apps.md.

### C-2026-04-17-6 — A ring needs `label` + `sublabel`, not siblings below

Scenario: Author renders the ring and puts the headline number as a separate `text` sibling. The ring's center is empty whitespace; the number floats below. Visually the ring "doesn't function" — it doesn't communicate what it's tracking.
Category: A (UX guidance gap in v0.4.0).
Expected skill guidance: `references/ux.md` § "The ring pattern that works" shows `progressRing(id, pathRef('/percent'), 100, { label, sublabel, size })` — the big number and its context line render INSIDE the ring. The resolver provides string fields for both. Note the builder name: there is no `progress` builder and no `variant: 'circular'`; `progressRing` and `progressBar` are separate primitives, and only the ring takes `sublabel` / `size`.
Verified in: references/ux.md § ring pattern; references/component-catalog.md § Feedback; apps/diet-tracker/faces/today/today.compact.ts + today.resolve.ts; clients/pwa/src/renderer/renderers/feedback.tsx (`ProgressRingRenderer`).

### C-2026-04-17-7 — Ring with `percent_of_goal = 0` reads as broken

Scenario: When no goal has been set, the resolver returns `percent_of_goal: 0`. The ring draws a grey track with no colored arc — it looks like the component is broken.
Category: A.
Expected skill guidance: When the semantic value is "unset" (not "0% complete"), return `percent_of_goal: 100` so the ring is fully drawn, and convey the "unset" meaning in the sublabel ("no goal set").
Verified in: references/ux.md § ring pattern; apps/diet-tracker/faces/today/today.resolve.ts.

### C-2026-04-17-5 — **[v1-era]** Description apostrophes break the scaffolded manifest

Scenario: `scaffold.sh` substituted `__APP_DESC__` into a single-quoted TS string in `manifest.ts.tmpl`. A description containing `today's` produced `'Log meals; see today's calories'` — broken TS.
Category: D (template defect).
Why it no longer applies: there is no `manifest.ts` and no `manifest.ts.tmpl`. The manifest is the `moumantai` section of `package.json`, scaffolded from `templates/package.json.tmpl`, and JSON string escaping has no single-quote form to break. The general lesson survives — a template that interpolates user prose must quote for the target syntax — but the specific defect cannot recur.
Verified in: templates/package.json.tmpl; references/app-structure.md § "The manifest".
