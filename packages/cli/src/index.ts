/**
 * `@moumantai/cli` — the `moumantai` command, as a library.
 *
 * The bin is `lib/bin.js`; everything it does is exported here so the
 * composition gate and the test suite can drive the same code paths in-process.
 *
 * @module @moumantai/cli
 */
export { runCli } from './cli.ts'
export {
  EXIT_OK,
  EXIT_ERROR,
  EXIT_UNAVAILABLE,
  USAGE,
  UsageError,
  DEFAULT_PROFILE,
  parse,
  type Parsed,
} from './args.ts'
export {
  stdioIo,
  recordingIo,
  ReadAbortedError,
  type Io,
  type RecordingIo,
  type ReadLineOptions,
} from './io.ts'
export {
  initMoumantaiProfile,
  initCompanionProfile,
  writeDefaultPreset,
  BUNDLES,
  COMPANION_BUNDLES,
  DSH_WEB_BUNDLES,
  DEFAULT_PRESET_ID,
  type ProfileInitResult,
} from './profile.ts'
export { linkMoumantaiWorkspace, repoCheckout, PACKAGE_ROOT } from './checkout.ts'
export { spawnDsh, dshArgv, dshBinPath, REPO_ROOT } from './dsh-bin.ts'
export { dshHome, profileDir, moumantaiHome, adminFile, presetRoot, appDataDir } from './paths.ts'
export {
  AdminClient,
  adminClient,
  readAdminEndpoint,
  timeoutFor,
  AdminApiError,
  HostNotRunningError,
  INSTALL_TIMEOUT_MS,
  REQUEST_TIMEOUT_MS,
  type AdminEndpoint,
  type DeviceRecord,
  type FetchLike,
  type HealthReport,
  type HostConfig,
  type InstallOutcome,
  type InstallRecord,
  type PruneRequest,
} from './admin-client.ts'
export {
  fetchReadiness,
  setAppSecret,
  type AppReadiness,
  type MissingSecret,
} from './admin-client-setup.ts'
export { openAdmin, type AdminCommandOptions } from './admin-command.ts'
export { bootKernelOnly, moumantaiRowIds, type BootKernelOptions, type KernelHost } from './boot.ts'
export { terminalInteraction, type InteractionLog } from './interaction.ts'
export {
  checkCredentials,
  piAiProviders,
  apiKeyEnvVars,
  storedCredentialKeys,
  kernelPatchFile,
  type CredentialReport,
  type CredentialStatus,
} from './credentials-check.ts'
export { runInit } from './commands/init.ts'
export { runStart, runningHost, type Spawner } from './commands/start.ts'
export { runAuth, providerKey, PI_AI_SCOPE } from './commands/auth.ts'
export { runApp } from './commands/app.ts'
export { runDevice, deviceCode, MAX_PAIR_MINUTES } from './commands/device.ts'
export { runConfig, runWorkspace, runHealthz, editorOf } from './commands/host.ts'
export type { ConfigCommandOptions, EditorSpawn } from './commands/host.ts'
export * from './admin-client-settings.ts'
export { runMigrateGen } from './commands/migrate-gen.ts'
export { runImportV1 } from './commands/import-v1.ts'
