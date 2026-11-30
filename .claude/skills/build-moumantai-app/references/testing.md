# Testing

There are no MCP validators. Correctness is gated by commands you can run:

| Step | Command |
|---|---|
| Regenerate migrations after a schema edit | `npx moumantai app migrate-gen <path>` (no running host needed) |
| Typecheck every app against the current SDK | `task apps:typecheck` (= `npx tsc --noEmit -p apps/tsconfig.json`) |
| Install / refresh the app on a running host from your checkout | `npx moumantai app link <path>` |
| Grant the capabilities it asked for | `npx moumantai app approve <id>` |
| Rebuild + hot-swap a linked app when its source changes | `npx moumantai dev` (instead of `start`) |
| Prove a real app still builds, migrates and composes | `packages/runtime/tests/composition/real-apps.test.ts` (via `task host:test` = `npm run test:packages`) |
| Full UI flow | `task e2e` |

## Where tests live

- **Framework tests**: `packages/**/tests/` (Vitest). They must **never import from `apps/`** — only paths may cross that boundary. The synthetic app they drive is `packages/runtime/tests/fixtures/test-app/`.
- **App-specific tests**: the apps repo (`moumantai-apps`), not this repo. That is the whole reason for the boundary rule above.
- **E2E**: `clients/pwa/tests/e2e/core-loop.spec.ts` (Playwright), driven by `scripts/with_server.py`.

## The composition gate — `real-apps.test.ts`

`packages/runtime/tests/composition/real-apps.test.ts` is the one suite that drives the `apps/` submodule instead of the fixture, on the real Loader-booted `moumantai-test` profile. Per app (`spend-tracker`, `diet-tracker`, `todo`, `scoreboard`, `zellij`) it asserts:

- the real installer runs end-to-end: esbuild artifact inside the profile, stage validation, migrations, directory record, preset, loader row; `record.state === 'active'` and the artifact file exists;
- **installing does not mount code** — `isInstalled(id)` is true while `peek(id)` is still undefined;
- leasing emits exactly one `moumantai/app/activated`, and `mmtFaces.list(id)` matches the expected face ids **in `position` order**;
- a `moumantai/view/changed` event resolves every face;
- **both size classes serve a non-empty and *different* component set** — `componentsFor(id, faceId, COMPACT)` vs `EXPANDED`. This is the test that catches a face registered for only one size class.

A second case runs a tapped `ui: 'direct'` tool through `mmtUiActions.invoke` and a model-called tool, then reads the row back out of the app's real SQLite file with raw `sql` (not the app's Drizzle table — a test may not import from `apps/`).

Stood in for: the `dsh plugin add` launcher (a fake that links a local package the way pnpm's `link:` does) and the LLM. The suite `skipIf`s a missing submodule.

## What a tool / resolver test should assert

- **Tool tests** — after `execute`, assert both the returned `result` shape AND the DB state via a direct Drizzle query. Return-only assertions pass even for no-ops.
- **Resolver tests** — assert the exact shape the design doc declared, not "data is defined." The resolver test IS the contract between the face and its components.
- **Failure cases** — every delete/update tool should have a "not found → returns `{ error }`" test.
- **Registration** — one assertion that the tool names and face ids match the design inventory.

Avoid:
- Mocking `db`. Use a real SQLite file/`:memory:` through the framework.
- Snapshot tests of objects with timestamps or UUIDs.

### The UTC-vs-local date trap

Tools that compute "today" use `new Date().toISOString().slice(0, 10)` — UTC. If a test seeds rows with `Date` manipulation in local time, a run at 11pm in UTC−5 can put the fixture's "today" on a UTC date the tool no longer counts as today. Symptoms: test passes on developer machine, fails in CI.

- Seed rows with stable ISO strings: `eaten_at: '2026-04-16T12:00:00.000Z'`.
- Don't assert "today" aggregates unless the tool is parameterized against a fixed date.
- If the tool hard-codes `new Date()`, either inject a clock or test the non-today cases.

This is the *test* half of the problem. The *product* half — bucketing a record onto the wrong calendar day — is in `references/external-data-apps.md` § "date bucketing".

## E2E — `task e2e`

`task e2e` hands both processes to `scripts/with_server.py`, which drains their pipes, kills their whole tree on exit (Windows included), and mints a temp `$DSH_HOME`:

```sh
uv run python scripts/with_server.py --temp-dsh-home --timeout 300 \
  --label host --server "node clients/pwa/tests/e2e/harness/host.mjs" --port 3111 --health /healthz \
  --label pwa  --server "node clients/pwa/tests/e2e/harness/pwa.mjs"  --port 4183 --health -   \
  --env MOUMANTAI_PORT=... --env PWA_PORT=... --env PWA_URL=... --env VITE_WS_URL=...          \
  -- npx playwright test --config clients/pwa/playwright.config.ts
```

Its flags: `--server` / `--port` (repeatable, paired), `--label`, `--health <path>` (`-` = TCP only), `--timeout`, `--env KEY=VALUE`, `--cwd`, `--temp-dsh-home`, `--keep`, `--control-file`, then the command after `--`. Ports are fixed rather than ephemeral because `MOUMANTAI_PORT` must be known before the host starts and `VITE_WS_URL` before the PWA is built.

Nothing in the flow is a double except the model. `harness/host.mjs` runs the **shipped** CLI (`node packages/cli/lib/bin.js init --profile moumantai-test`) on the temp home, links `@moumantai/dsh-test-llm` into the profile's module fallback, then execs `dsh --profile moumantai-test --patch e2e.patch.yml`. `harness/pwa.mjs` serves a production `vite build`. The spec drives the real `moumantai` CLI and a Chromium browser, and asserts on **visible text or accessible role**, never on a store.

The core loop it proves, in order: the CLI installs a converted app into the running host → an unpaired PWA shows its pairing code → `device pair` + `device approve` connects it and shows the app → both faces render from the artifact → **a tap with no inputs comes back as `missing_inputs` and raises the input sheet** → filling the sheet runs the tool and the face refreshes → a chat turn reaches the agent and the mock reply appears → a reload restores the transcript → the host restarts and the PWA reconnects with its data.

### Writing an E2E case

- Wait for navigation to settle; the surface is WS-driven, so allow a beat after that. Generous timeouts (5s+) on `expect(locator).toContainText(...)`.
- Assert on visible text, not DOM structure.
- **Mutations go through a real invocation.** The mock LLM means you never need an API key: tap a `ui: 'direct'` control and complete the missing-inputs sheet, or send a chat turn the patched model answers. Do **not** mutate the DB from the test to "prove" the face updates — that proves nothing about the tool or the broadcast path.

## Relationship between layers

- `task apps:typecheck` proves the app still matches the SDK's generated option types. Nothing else.
- `real-apps.test.ts` proves install → migrate → activate → resolve → invoke. Does not prove pixels.
- `task e2e` proves the UI reflects host state through the full stack, including pairing and restart recovery. A passing composition gate with a failing E2E is usually a `pathRef` mismatch.

## Source of truth

- `packages/runtime/tests/composition/real-apps.test.ts` — the converted-apps composition gate.
- `packages/runtime/tests/fixtures/test-app/` — the synthetic app framework tests drive.
- `clients/pwa/tests/e2e/core-loop.spec.ts` — the E2E spec, and `harness/host.mjs` / `harness/pwa.mjs` beside it.
- `scripts/with_server.py` — start/wait/teardown harness (`task e2e:harness-test` unit-tests it).
- root `Taskfile.yml` (`apps:typecheck`, `e2e`) and `packages/Taskfile.yml` (`host:test`, `host:composition`).
