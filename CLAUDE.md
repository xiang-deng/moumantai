# Moumantai — codebase rules

Read this before writing code. Subsystem-specific rules live in `<dir>/CLAUDE.md` files that lazy-load when Claude reads files in that subtree — don't restate them here.

## Workflow

1. Pick a clear scope — an open issue, a known cleanup item, or a feature.
2. Read the `spec.md` of every module you depend on (or its source if none exists).
3. Branch from `master`. Pick a topic name; the `{slug}` naming is a convention, not enforced.
4. Write minimal code. Tests verify behavior, not implementation, and are part of the same task — not a separate one.
5. On completion: update `spec.md` if you changed the public contract. The `spec-md-curator` subagent can audit and edit specs.
6. PR title: short, imperative. Body covers what / how to verify / deviations.

**Handoff = spec.md.** A module with a non-trivial public surface gets one. Must contain: **Purpose** (one sentence), **Public API** (signatures + one-line descriptions), **Dependencies**, **Constraints**, **Example** (one happy path). Keep it shorter than the source.

## Contract & type integrity

- **One canonical definition per shared type.** Wire messages, enums, and runtime constants (`DeviceClass`, `VoiceStateValue`, `BinaryFrameType`, `CloseCode`, …) live in `shared/protocol/proto/moumantai/v1/*.proto`; consumers import bindings via `from '@moumantai/protocol/generated/moumantai/v1'`. The only non-generated surfaces are `shared/protocol/src/scope.ts` and `shared/protocol/src/binary-frame.ts`, both re-exported as `@moumantai/protocol`. Never duplicate a type literal union to avoid a cross-package import.
- **Discriminated unions use separate interfaces.** `type X = A | B | C` where each variant is its own interface — never a single interface with optional payload fields (defeats TypeScript narrowing).
- **Dependency direction.** `clients/pwa → packages/sdui-web → shared/protocol` and `packages/* → shared/protocol`. PWA and `@moumantai/sdui-web` code NEVER import from `packages/runtime` or DSH; host packages NEVER import from `clients/pwa/`. `task host:boundaries` (`scripts/check-package-boundaries.mjs`) enforces this — not the npm workspace, which happily resolves a hoisted import across the line.
- **Framework-level changes need their own test.** Even a one-line change needs (a) a test proving the new behavior, and (b) a test proving the old behavior still holds.

Protocol-evolution rules (additive only, locked oneof, `[packed=true]`, …) live in `shared/protocol/CLAUDE.md` and lazy-load when working there.

## Testing

| Layer       | Tool       | Verifies                                       | When                       |
| ----------- | ---------- | ---------------------------------------------- | -------------------------- |
| Unit        | Vitest     | Functions, pure logic, query building          | Every module               |
| Integration | Vitest     | Cross-module workflows (schema → DB → handler) | Every milestone checkpoint |
| E2E         | Playwright | Full UI flow through the PWA                   | When UI is wired           |

- Host (`packages/`): unit in `packages/**/tests/` — `task host:test` (= `npm run test:packages`) runs `npm run build` (`tsc -b` + companion client bundle) **first**, then vitest. Composition tests boot the real profile from built `lib/`, so `npx vitest run <file>` on its own is only valid after `npm run build`.
- Composition gate: `task host:composition` boots three real profiles under plain Node — standalone `default`, standalone `dev` (`MOUMANTAI_DEV=1`), and DSH `companion` (`dsh-base` + `dsh-web-app` + `dsh-plugin` + `dsh-companion`) — and asserts every outer + child-Context `mmt-*` loader row is ACTIVE bar the two deliberately-disabled dev rows (`mmt-dev-watch`, `mmt-drafts`). In a test, `bootTestHost()` from `@moumantai/test-support` boots the same composition in-process and hands back both `ctx` and `agentCtx`.
- Install gate: `task host:install-check` — opt-in, NOT part of `host:test` (minutes; needs the npm registry). The dev checkout junction-links the workspace into the profile, which hides every install failure; this gate takes the user's path instead: packs every publishable package, pnpm-installs the CLI from the tarballs, runs `moumantai init --install` under the pinned pnpm's build-script policy, starts the host, installs the fixture app, and asserts every row ACTIVE (`scripts/verify-install.ts`; `-- --keep` keeps the temp dir).
- E2E: `task e2e` — Playwright against a real host launched through `dsh --profile moumantai-test` by `scripts/with_server.py` (temp `$DSH_HOME`, process-tree teardown, mid-suite restart).
- PWA unit: `clients/pwa/tests/unit/`.
- Tests must not import from `apps/`. Fixture: `packages/runtime/tests/fixtures/test-app/`.

## Canonical conventions

- **Schema**: Drizzle `sqliteTable()` + `id()`, `timestamps()` from `'@moumantai/app'`.
- **Imports**: `from '@moumantai/app'`, `from '@moumantai/app/ui'`, `from 'drizzle-orm'`, `from 'drizzle-orm/sqlite-core'`.
- **Manifest**: `package.json#moumantai` — `id` (kebab-case), `displayName`, `description`, `icon` (a Material Symbols name, never a path or emoji), `color`, `entry`, `capabilities` (subset of `http` · `assets` · `credentials` · `notifications` · `background`), `sdk` (the `@moumantai/app` range this app was written against, required), `settingsVersion`. There is no authored `manifest.ts` and no DSH artefact in the package. `AppSpec.migrationsFolder` is gone: migrations are read from the package's own `drizzle/`.
- **Tools**: `defineTool({ name, description, input: z.object({…}), invocation: { model, ui: 'direct' | 'agent' | 'forbidden' }, timeoutMs?, execute(ctx, args) })`. `input` is a Zod schema (not a parameter vocabulary) and must survive the trip to JSON: a type with no JSON form — `z.date()`, `z.bigint()`, `z.map()`, `z.set()` and kin — is refused at definition time rather than flattened to `{}`, which would have told the model "any JSON is fine" and then had the author's own schema reject everything it sent. Take an ISO-8601 `z.string()` and convert inside `execute`. `execute` takes the call context first and the parsed args second and returns `{ result, error?, missing? }` — `result` is required even on the error path. Defaults: `model: true`, `ui: 'forbidden'`, and the host's 120 s deadline when `timeoutMs` is omitted — declaring `timeoutMs` asserts the body observes `ctx.signal`.
- **Actions**: `invokeTool(tool, args?, { askAgent })` from `@moumantai/app/ui`. `askAgent` is the message shown when the invocation reports missing inputs; v1's `escalationPrompt` is gone.
- **Faces**: `defineFace()` with synchronous Drizzle queries in `resolve({ db, params })` (**never `async`** — `resolve` runs synchronously on `better-sqlite3`, and returning a `Promise` sanitizes to `{}`). Optional `params` declares typed view-state the agent can steer; resolvers fill defaults via `params.x ?? fallback()`, and every param must be optional (`required: true` is a validation error). `viewToolDescription` is required on **every** face, parameterized or not: the framework synthesizes a `view_<faceId>` tool for every face, because that tool is the model's only way to change what the user is looking at — for a face with no params it just navigates. **Never author a tool named with the reserved `view_` prefix, or `update_context`.** Both are refused by `defineTool` and again by the artifact validator, because a tool is just an object and an artifact can list one without ever calling `defineTool`. Components read view-state via `pathRef('/$params/<key>')`.
- **Param boundaries (faces)**: params describe **how** data is shown (filter, slice, focus), never **what** data exists. Mutations stay in tools.
- **Param merge (faces)**: by default each `view_<faceId>` call **replaces** the entire params bag. Multi-dimension filter chips opt into `paramsMerge: 'merge'` on `defineFace` so successive partial calls compose; `null` per-field is the per-dimension reset. Document the merge semantics in `viewToolDescription`. `defineFace` rejects a non-integer or `< 1` `paramsVersion`, a `paramsMerge` outside `replace | merge`, `paramsMerge: 'merge'` without `params`, a `kind` outside `compact | expanded`, and a `refresh.every` that does not match `/^\d+(s|m|h)$/` — each of those degrades silently at runtime (a fractional `paramsVersion` drops every device's view state; an unparseable `every` falls back to 60 s), so they fail at definition time instead.
- **Size variants**: `compact` and `expanded` are two separate `defineFace` calls (`face.compact.ts` / `face.expanded.ts`) sharing one `id`, and **every** variant must be listed in the app's `faces` array — a v2 artifact is one bundle, so nothing is discovered on disk and nothing auto-loads. A size class with no variant falls back to the registry's `default` (the kindless entry, or else the first kinded one), so shipping only `compact` does not lose the face — it silently renders the glance layout on a phone. Only the `default`'s resolver runs, which is why both variants import `resolve`, `params` and `viewToolDescription` from one shared `<face>.resolve.ts`. A face with no `kind` is the deliberate one-layout-fits-all case.
- **Components**: `list` not `listComponent`, `switchToggle` not `switchComponent`, `progressRing` / `progressBar` (there is no `progress` — the old union component was removed from the proto), `select` not `dropdown`.
- **Configuration**: an operator knob is a `.volatile()` Schemastery field on the owning row's `Config` schema (`mmt-device-server`, `mmt-devices`, `mmt-registry`), projected by `@deepseek-ai/dsh-settings` into live settings forms persisted in the active profile's `cordis.patch.yml` (via `@deepseek-ai/dsh-config-editor`, with one-time auto-import of legacy `$DSH_HOME/settings.yaml`) — never a new `!!js process.env` expression. A secret is `ctx.credentials` (`MOUMANTAI_<APP>_<NAME>`), never a settings value. Per-app settings are the app author's zod schema in Moumantai's own `moumantai_app_settings_v1` domain, not a DSH namespace.
- **DB**: Drizzle query builder (type-safe), not raw SQL.

## Naming

The codebase is **mixed-case**: wire envelope + component props are camelCase, SQL columns + Drizzle props are snake_case, LLM tool params are snake_case. When adding a new wire field or prop, **match the surrounding case in the file you're editing** rather than starting a new convention.

Pinned (don't move):

- App IDs as wire values: `kebab-case` (`spend-tracker`)
- Face IDs / scope strings as wire values: lowercase
- Env vars: `SCREAMING_SNAKE_CASE`
- Component names in the design-system catalog and the proto messages: `PascalCase` (`Button`, `Card`, `ProgressRing`, `ProgressBar`). On the wire a component is a `ComponentDef` oneof field, so the field name is snake_case (`progress_ring`)

**Kotlin caveat**: don't introduce kotlinx-serialization sealed-class wire polymorphism with `@SerialName(...)` discriminators if a `JsonNamingStrategy` is ever added — the strategy transforms `@SerialName` annotations too ([kotlinx-serialization #3003](https://github.com/Kotlin/kotlinx.serialization/issues/3003)). Today's Kotlin uses plain data classes + `ignoreUnknownKeys = true` — safe.

## Toolchain

Invoke repo-level Python via `uv run python <script>` — never bare `python`/`python3` (bypasses `uv.lock` and the pinned interpreter). ESP-IDF is the exception: use `clients/esp32/tools/run_idf.py` (Windows MSys-friendly), or set `IDF_PY=python tools/run_idf.py` — the wrapper re-execs itself under the Espressif venv, so any interpreter works (it used to need the venv's own python and died on `click` otherwise). First-time setup: `task setup` (= `mise install && uv sync`). Per-machine paths in `.mise.local.toml` ← `.mise.local.toml.example`.

`zig` is pinned only so `zig cc` can serve as the **host** C compiler for the two C conformance legs; the ESP32 xtensa cross-compiler cannot, because those legs run the harness they build. `node`, `npm`, `npx`, `pnpm` and `task` are **mise-managed** — run them as `mise exec -- <cmd>` (or from a shell with mise activated) so you get the pinned Node 24.22 and pnpm rather than whatever is on `PATH`. DSH's floor is 24.9.0 and `dsh plugin` forwards to pnpm.

Formatting: `task format` **writes** (pre-commit's writing hooks + Prettier 3.8.3 + ruff + clang-format + buf + Spotless); `task format:check` is **non-destructive** — its checkers are pinned to pre-commit's `manual` stage, so it inspects the tree instead of reformatting it. Use `format:check` before pushing; `format` when you want the fixes.

## Workspace layout

Each workspace (`packages/`, `shared/protocol/`, `clients/<id>/`) owns a `Taskfile.yml`. The `vars:` block is the **SSOT for workspace metadata** (`WORKSPACE_ID`, `WORKSPACE_TYPE`, plus `FORM_FACTOR`/`PLATFORM` for clients); the `tasks:` block declares its commands. The root `Taskfile.yml` includes each under its `WORKSPACE_ID` namespace — `packages/` is the **host** workspace, so its tasks are `host:build`, `host:test`, `host:composition`, … . `clients/registry.md` is regenerated from client Taskfiles by `scripts/build-registry.py`.

The host and `shared/protocol` are one TypeScript solution: `tsconfig.json` at the root references every project, each extends `tsconfig.host.json` (Node ESM, `NodeNext`, `composite`), and `tsc -b` emits `lib/` per package — no bundler on the host path. Relative imports carry the `.ts` extension in source and are rewritten to `.js` on emit. Package `exports` point at `lib/`, so anything that runs the host (the CLI, the composition gate, vitest) needs `npm run build` first.

`apps/` is a git submodule of [`moumantai-apps`](https://github.com/xiang-deng/moumantai-apps) — example plugins live outside the host repo. Clone with `git clone --recurse-submodules`, or run `git submodule update --init` after cloning.

## Git

- Branch from `master`. Never work directly on `master`.
- Commit-message prefixes: `feat:` `fix:` `refactor:` `docs:` `test:` `cleanup:` + concise description.
- Read your own diff before committing.

## Lessons that earned their slot

- **Separate files > branching logic.** Per-device UI = `face.expanded.ts`, `face.parts.ts` — not one file with `if device ==`.
- **Code is truth, docs are claims.** When they disagree, fix the doc — but first verify the code is what you actually want.
- **Verify "dead" before deleting.** "Zero callers" claims have been wrong many times. Grep for usage immediately before delete; let the compiler / tests confirm after.
- **A format gate must not write.** `task format:check` used to run pre-commit's _writing_ hooks over the whole tree and then report, as the failure, the diff it had just created — so it could never answer "was this tree already formatted?". The checkers now live on pre-commit's `manual` stage and the writers on `pre-commit`; `format:check` is `--check` only.
- **A tap resolves in the app the client says it tapped.** `InvokeActionMsg.app_id` — what the device was showing when the finger landed — picks the app, and its escalation cue names that app's chat; `appIdOfScope(conn.viewScope)` is only the fallback for a client that states none, because the server's view can move under an in-flight tap (Home's `navigate`). The same `actionId` still means different things on `home` and on `app:<id>` — never key a component action on an app id it might outlive.

## Where to go next

| For work in…                                | Read                                                                                                                        |
| ------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `packages/` (the host)                      | each package's `spec.md` (public API, dependencies, invariants)                                                             |
| Booting a host in a test                    | `packages/test-support/spec.md` — `bootTestHost`, `tempHome`, `buildFixtureArtifact`                                        |
| Why a loader row is not ACTIVE              | `scripts/verify-dsh-composition.ts` — the required-row list and the gate's failure output                                   |
| `shared/protocol/`                          | `shared/protocol/CLAUDE.md` + `spec.md` — proto workflow, silent-drop defenses, pre-merge checklist, schema-evolution rules |
| `shared/protocol/design-system/`            | `shared/protocol/design-system/CLAUDE.md` — layout recipes, drift prevention; generated `authoring.md` / `rendering.md`     |
| `clients/esp32/`                            | existing `spec.md` — architecture, components, lifecycle                                                                    |
| Building a new plugin app                   | Skill: `build-moumantai-app` (auto-invokes on plugin work) — 6-phase TDD workflow + `references/`                           |
| Plugin app uses upstream data               | Skill reference: `external-data-apps.md` — cache-as-DB, resolvers-never-block, 3-tier data model, viewer-app SDK            |
| Validating a `.proto` change                | Subagent: `protocol-change-validator` — runs the 10-step pre-merge checklist                                                |
| Verifying a `spec.md` after edits           | Subagent: `spec-md-curator` — flags drift, can edit specs                                                                   |
| Workspace orchestration (`task --list-all`) | root `Taskfile.yml`                                                                                                         |
