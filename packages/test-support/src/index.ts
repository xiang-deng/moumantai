/**
 * `@moumantai/test-support` — the one place Moumantai tests get a real host.
 *
 * `bootTestHost()` boots the composed `moumantai-test` profile IN THIS PROCESS
 * (bundle patch layers + profile layer + a test overlay that mounts
 * `@moumantai/dsh-test-llm` and points `agent-default-model` at it), and returns
 * the settled root `Context`. No child process, no `--forceExit`: `dispose()`
 * unwinds the tree and removes the temp home.
 *
 * Test-only. Never list this package as a dependency of a shipped one.
 */
export {
  bootTestHost,
  writeDefaultPreset,
  DEFAULT_PRESET_ID,
  TEST_PROFILE,
  type BootTestHostOptions,
  type TestHost,
} from './boot.ts'
export { tempHome, removeHomes, waitFor } from './home.ts'
export { REPO_ROOT } from './profile.ts'
export { readPatchRows, configKeysOf, PLUGIN_PATCH, type PatchRow } from './patch.ts'
export {
  assertPluginShape,
  configSchemaOf,
  isStandardSchema,
  UNVALIDATED_CONFIG_ROWS,
} from './module-shape.ts'
export { fixtureAppDir, buildFixtureArtifact, type FixtureArtifact } from './fixture.ts'
export {
  ADD_BUTTON,
  FIXTURE_APP_ID,
  bootDevHost,
  editFixtureFace,
  fixtureCheckout,
  resolvedTotal,
  writeFakeDsh,
  type InstanceReader,
} from './drafts.ts'
export { turnEndingOf, type SessionLog, type TurnEnding } from './turns.ts'
