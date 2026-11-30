# @moumantai/test-support

**Purpose.** Boot the real composed `moumantai-test` profile **in-process** and hand a test the settled root `Context`, plus the temp-home, fixture-artifact and patch-file helpers every host test needs.

**Public API.**

- `bootTestHost(options?): Promise<TestHost>` — mounts the same tree `dsh --profile moumantai-test` mounts (bundle layers → profile layer → test overlay → `options.patch`) through `@deepseek-ai/dsh-app-boot`'s `boot()`. Options: `{ home?, patch?, env?, settings?, reply?, mockLlm?, keepHome? }`. Returns `{ ctx, home, profileDir, port, dispose() }`.
  - The overlay patches `mmt-device-server` with `pairingRequired: false` (as the composition `base`), inserts `@moumantai/dsh-test-llm`, and points `agent-default-model` at `{ provider: 'mock', model: 'mock' }` (`mockLlm: false` skips the last two). The port is **not** a row key: `bootTestHost` exports `MOUMANTAI_PORT=0`, which the `mmt-web` row's `!!js` expression reads, so the listener takes an OS-assigned port; `port` is read back from `webServer.port` after boot. There is no probe-then-bind window for a concurrent test to lose.
  - `settings` is the USER settings layer, written to `<profileDir>/cordis.patch.yml` before boot — one entry per row id (`{ 'mmt-device-server': { pairingRequired: false } }`, also translating legacy `moumantai-*` namespace names). It is the layer ABOVE the composition `base` that `patch` sets, so it is how a test says "the operator turned this off" rather than "the composition shipped it off", and exercises the layering `moumantai config show` reports. Written as JSON text into `cordis.patch.yml` (JSON is valid YAML), so this package needs no YAML dependency.
  - `home` reuses an existing `$DSH_HOME` — that plus `keepHome: true` on the first boot is the restart-recovery recipe.
  - `dispose()` unwinds the tree, restores `process.env`, and removes homes it created. Vitest exits without `--forceExit`.
- `writeDefaultPreset(home)` — legacy helper that seeds `mmt-home` on disk (`mmt-home` and `mmt-edit` are declared directly in the kernel/plugin bundles); `DEFAULT_PRESET_ID` (`mmt-home`), `TEST_PROFILE` (`moumantai-test`).
- `REPO_ROOT`.
- `tempHome()`, `removeHomes()` (an `afterEach` sweep of every home `tempHome` made), `waitFor(fn, timeoutMs?, stepMs?)` — also reachable as the `@moumantai/test-support/home` subpath, which is how the CLI suites take their temp homes without pulling cordis and app-boot into the process.
- `fixtureAppDir`, `buildFixtureArtifact(home, sourceDir?, profile?)` → `{ …BuiltApp, file, url }` (content-hashed filename, `pathToFileURL`; P11).
- Drafts suites (`src/drafts.ts`, shared by `packages/drafts` and `packages/device-server` so no test imports another package's tests): `bootDevHost(home?, keepHome?)` — `bootTestHost` as a `MOUMANTAI_DEV=1` host, the device server in `devMode`, the installer behind `writeFakeDsh(home)` (the one stand-in `dsh plugin add`, no pnpm: a local directory is recorded as `link:` and junctioned, a `git+file://` spec is recorded verbatim and copied — pnpm 11.3's end states — and every call appends its spec to `<home>/fake-dsh.log`); `fixtureCheckout(temps)` — the fixture copied to a temp checkout outside the repo with an `add_btn` (`ADD_BUTTON`) wired to `add_note` and a `node_modules` of its own; `editFixtureFace(dir)` (`notes-list` reports 42 more); `resolvedTotal(ctx, key)` — `notes-list`'s `total` on an instance, waiting out `APP_UPDATING`; `FIXTURE_APP_ID`; `InstanceReader` (the structural `ctx` it reads, since this package does not import the runtime).
- `turnEndingOf(session, requestId): TurnEnding | undefined` (`'completed' | 'failed' | 'aborted'`) — how the turn that ran the message carrying `requestId` ended, read from a session log (`SessionLog`: anything with `snapshotEvents()`, i.e. an `Agent.session`; structural, since this package does not import the agent plane); `undefined` until it has.
- `readPatchRows(file)`, `configKeysOf(row)`, `PLUGIN_PATCH`, `PatchRow` — the row list of a `cordis.patch.yml`, and the config keys one row declares.
- `assertPluginShape(row, module)`, `configSchemaOf(module)`, `isStandardSchema(v)`, `UNVALIDATED_CONFIG_ROWS` — the module-shape guards' assertions. The exemption set is EMPTY and stays empty: every `mmt-*` row publishes a Standard Schema `Config`, so a row with a `config:` block and no schema fails the guard rather than joining a list.

**Dependencies.** `@deepseek-ai/cordis` (peer), `@deepseek-ai/dsh`, `@deepseek-ai/dsh-app-boot`, `@deepseek-ai/cordis-plugin-include`, `@moumantai/app-tools`, `@moumantai/dsh-test-llm`. It deliberately does **not** depend on `@moumantai/cli` (which pulls the mini-app plane and the installer in); `profile.ts` is its own copy of the profile bootstrap.

**Constraints.** Test-only (`private: true`). There is no free-port probe: a port picked and then handed over is a TOCTOU, so `bootTestHost` binds port 0 and reads the bound port back (as the composition gate does from its child's log). `removeHomes()` SLEEPS between its five attempts per home (a tight retry loop gave Windows no chance to release the handle it was waiting for) and logs a final failure, because a leaked temp home is a leaked sqlite handle that surfaces as `EBUSY` in an unrelated test. `bootTestHost` sets `DSH_HOME` / `MOUMANTAI_PORT` on `process.env` for the boot (Loader `!!js` config expressions read them) and restores them on dispose, so one test file boots hosts sequentially, not concurrently. It installs no process signal handler and no `installFailLoud`. It creates `<profile>/moumantai/` and provides `profileContext` + `PluginPackages` runtime resolution, matching the `dsh` launcher. A boot costs ~2 s.

**Example.**

```ts
const host = await bootTestHost({ reply: 'hi there' })
try {
  const handle = await host.ctx.mmtAppAgents.getOrResume('home')
  handle.agent.followup(
    createUserMessage({ content: [{ type: 'text', text: 'hello' }], source: { kind: 'user' } }),
  )
  await handle.agent.whenIdle()
  expect(host.ctx.mmtChat.snapshot('home').payload.messages).toHaveLength(2)
} finally {
  await host.dispose()
}
```
